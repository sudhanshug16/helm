import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ACP_DEFAULT_ALLOWED_TOOLS, type AgentRole, type AgentRoleTemplate, type HelmStreamEvent, type ModelConfig, type RunWork, RUN_TAKEN_UP_SUMMARY, helmAgentTemplate, newId, workEnded, workGoing } from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupDirs, sleep, startDaemon, until, type TestDaemon } from "./helpers";

/**
 * `threads.send` while Helm is mid-run: the owner's message steers the active run by default
 * (`delivery: "steer"`), or queues behind it with `delivery: "followup"`. Covered on every harness:
 * native `codex app-server` (`turn/steer`, with interrupt fallback), the `claude` CLI and ACP agents that can (into the
 * live turn), other ACP agents (interrupt + immediate continuation), and the direct-API loop (in-run injection).
 * A message never ends a command the turn has running; only Stop does.
 */

const MOCK_CODEX = join(import.meta.dir, "fixtures", "mock-codex-app-server.ts");
const MOCK_ACP = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");
const work = mkdtempSync(join(tmpdir(), "helm-chat-steer-"));
const BIN = join(work, "bin");
const CODEX_LOG = join(work, "codex.log");
const ACP_LOG = join(work, "acp.log");
const CLAUDE_LOG = join(work, "claude.log");
const MOCK_CLAUDE = join(work, "mock-claude.ts");

/**
 * `claude -p` stand-in with stream-json both ways, as Claude Code 2.1.358 does it. HANG streams, then waits for a message or
 * SIGINT; DEAF takes none. BACKGROUND starts a command in the background that is done once the file named after it exists, and
 * dies with it (THENFAIL: what Claude does about it then fails; TWICE: it was two, with a step for each). A reply to a message
 * with ENDS, in BACKGROUND or later, is not complete before the command is done. BUILD runs one in the foreground, after a while with LATE.
 */
const MOCK_CLAUDE_SRC = String.raw`
import { appendFileSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.341 (Claude Code)"); process.exit(0); }
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const nextMessage = async () => { const { value, done } = await input.next(); return done ? undefined : JSON.parse(value); };
const stdin = (await nextMessage()).message.content[0].text;
appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify({ args, stdin, pid: process.pid }) + "\n");
const i = args.indexOf("--session-id");
const r = args.indexOf("--resume");
const sid = i >= 0 ? args[i + 1] : r >= 0 ? args[r + 1] : "11111111-2222-4333-8444-555555555555";
const out = (o) => process.stdout.write(JSON.stringify({ ...o, session_id: sid }) + "\n");
out({ type: "system", subtype: "init", model: "claude-sonnet-5-5" });
const say = (text, error) => {
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } } });
  out({ type: "result", subtype: "success", is_error: !!error, result: error ?? text, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
};
if (stdin.includes("DEAF")) {
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "A long text" } } });
  setInterval(() => {}, 1000);
} else if (stdin.includes("BUILD")) {
  const [, late, file] = /BUILD( LATE)? (\S+)/.exec(stdin);
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Building." } } });
  let more;
  void nextMessage().then((message) => { more = message; });
  if (late) while (!more) await Bun.sleep(20);
  out({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "toolu_fg", name: "Bash", input: { command: "build app", description: "Build the app" } }] } });
  while (!existsSync(file) || !more) await Bun.sleep(20);
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_fg", content: "built" }] } });
  if (more) out({ ...more, isReplay: true });
  say(more ? "answer to: " + more.message.content[0].text : "Built.");
  process.exit(0);
} else if (stdin.includes("HANG")) {
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Working on it" } } });
  const more = await nextMessage();
  out({ ...more, isReplay: true });
  out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "answer to: " + more.message.content[0].text } } });
  out({ type: "result", subtype: "success", is_error: false, result: "", total_cost_usd: 0 });
} else if (stdin.includes("BACKGROUND")) {
  const file = /BACKGROUND (\S+)/.exec(stdin)[1];
  out({ type: "assistant", message: { id: "m1", content: [{ type: "tool_use", id: "toolu_bg", name: "Bash", input: { command: "fetch-model big", description: "Download the big model", run_in_background: true } }] } });
  out({ type: "system", subtype: "background_tasks_changed", tasks: [{ task_id: "b1" }] });
  out({ type: "system", subtype: "task_started", task_id: "b1", tool_use_id: "toolu_bg" });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_bg", content: "Command running in background with ID: b1." }] } });
  process.on("SIGINT", () => process.exit(0));
  const ended = () => {
    out({ type: "system", subtype: "task_notification", task_id: "b1", tool_use_id: "toolu_bg", status: "completed", summary: "done" });
    out({ type: "system", subtype: "background_tasks_changed", tasks: [] });
  };
  const step = (text, error) => {
    out({ type: "system", subtype: "init", model: "claude-sonnet-5-5" });
    say(text, error);
  };
  let timer;
  const reply = async (text, to) => {
    if (!to.includes("ENDS")) return say(text);
    clearInterval(timer);
    out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Well. " } } });
    while (!existsSync(file)) await Bun.sleep(20);
    ended();
    say(text);
    step("The download is done.");
  };
  if (!stdin.includes("ENDS")) timer = setInterval(async () => {
    if (!existsSync(file)) return;
    clearInterval(timer);
    ended();
    if (stdin.includes("SLOWREMARK")) {
      out({ type: "system", subtype: "init", model: "claude-sonnet-5-5" });
      out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
      out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The download " } } });
      await Bun.sleep(200);
      out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "finished " } } });
      await Bun.sleep(300);
      out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "cleanly." } } });
      out({ type: "result", subtype: "success", is_error: false, result: "The download finished cleanly.", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
    } else if (stdin.includes("RAMBLE")) {
      out({ type: "system", subtype: "init", model: "claude-sonnet-5-5" });
      out({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } });
      setInterval(() => {
        out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Still talking. " } } });
      }, 150);
    } else {
      stdin.includes("THENFAIL") ? step("", "You have hit your limit") : step("The download is done.");
      if (stdin.includes("TWICE")) step("The other one too.");
    }
  }, 20);
  await reply("Download started.", stdin);
  for (let more = await nextMessage(); more; more = await nextMessage()) {
    out({ type: "system", subtype: "init", model: "claude-sonnet-5-5" });
    out({ ...more, isReplay: true });
    // No answer comes in the millisecond of its question.
    await Bun.sleep(5);
    await reply("answer to: " + more.message.content[0].text, more.message.content[0].text);
  }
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
const acpCancels = (sessionId: string): number => lines(ACP_LOG).filter((f) => f.dir === "in" && f.m?.method === "session/cancel" && f.m.params.sessionId === sessionId).length;
const claudeCalls = (): { args: string[]; stdin: string; pid: number }[] => lines(CLAUDE_LOG);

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
  autoArchiveSideChats: true,
  isDefaultPack: false,
});
const useRole = (tpl: AgentRoleTemplate): AgentRole => t.daemon.core.upsertRole({ role: tpl }).role;
const onHarness = (role: AgentRole, harness: string) => expect(t.daemon.runtime.harnessFor(role)).toBe(harness);
const useCodex = () => onHarness(useRole(template({ acpPreset: "codex-acp", model: "mock-large" })), "codex-app-server");
const useClaude = (model = "default") => onHarness(useRole(template({ acpPreset: "claude-acp", model })), "claude-cli");
const useAcp = () => onHarness(useRole(template({ acpPreset: "custom", acpCommand: process.execPath, acpArgs: [MOCK_ACP], model: "mock-large" })), "acp");
const useDirect = () => onHarness(useRole(helmAgentTemplate()), "direct-api:anthropic");

const newChat = (title: string) => t.daemon.core.createThread({ roleId: t.daemon.core.getDefaultRoleId()!, kind: "side_chat", title });
const send = (threadId: string, content: string, extra: Record<string, unknown> = {}) =>
  t.rpc("threads.send", { threadId, content, ...extra }) as Promise<{ message: { id: string }; runId?: string; steered?: boolean; waitsFor?: RunWork[] }>;
const run = (id: string) => t.daemon.core.runs.get(id)!;
const transcript = (threadId: string) => t.daemon.core.threads.transcript(threadId);
const texts = (threadId: string) => transcript(threadId).map((m) => m.content);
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

describe("codex app-server: native turn/steer", () => {
  beforeAll(useCodex);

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
    // What it wrote before the message stands before it, and its answer below.
    expect(texts(chat.id)).toEqual(["SLOW job", "working", "use the staging db", `steered: [${sent.message.id}] Owner (owner): use the staging db`]);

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
    await until(() => codexIn("turn/interrupt", codexThread).length > 0); // sent as the run settles; the mock logs it a moment later
    expect(codexIn("turn/interrupt", codexThread)).toHaveLength(1);
    const r2 = await until(() => runsOn(chat.id).find((r: { id: string }) => r.id !== r1));
    expect((await waitRun(r2.id)).status).toBe("completed");
    const text = codexTurnText(codexIn("turn/start", codexThread).at(-1));
    expect(text).toContain(`[${sent.message.id}] Owner (owner): switch to plan B`);
    expect(text).toContain("previous turn was stopped");
    // The interrupted turn's streamed text is kept.
    expect(transcript(chat.id).find((m) => m.runId === r1)?.content).toBe("working");
  });

  test("turn/steer rejected while a command runs: the message waits; Stop ends the command, and the next prompt says so", async () => {
    const chat = newChat("codex command");
    const r1 = (await send(chat.id, "SLOW NOSTEER COMMAND job")).runId!;
    await until(() => toolEvents(r1).length);
    const codexThread = t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId;
    await send(chat.id, "how many GB?");
    const r2 = await until(() => runsOn(chat.id).find((r: { id: string }) => r.id !== r1));
    await sleep(400);
    expect(run(r1).status).toBe("running");
    expect(codexIn("turn/interrupt", codexThread)).toHaveLength(0);
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await waitRun(r2.id)).status).toBe("completed");
    await until(() => codexIn("thread/backgroundTerminals/terminate", codexThread).length);
    expect(codexIn("thread/backgroundTerminals/terminate", codexThread)[0].m.params.processId).toBe("4711");
    const [, before, cut] = transcript(chat.id);
    expect([before!.content, cut!.runId as string]).toEqual(["working", r1]);
    expect(workEnded(cut!.toolCalls)).toMatchObject([{ title: "fetch-model big" }]);
    const text = codexTurnText(codexIn("turn/start", codexThread).at(-1));
    expect(text).toContain("how many GB?");
    expect(text).toContain("- fetch-model big\nNone of it is running any more");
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

describe("claude CLI: the message goes into the running turn", () => {
  beforeEach(() => useClaude());

  test("steer reaches the live process: same run, no interrupt, and it is not sent again", async () => {
    const chat = newChat("claude steer");
    const r1 = (await send(chat.id, "HANG please")).runId!;
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1));
    const callsBefore = claudeCalls().length;
    const sent = await send(chat.id, "actually summarize instead");
    expect(sent).toMatchObject({ steered: true, runId: r1 });
    expect((await waitRun(r1)).status).toBe("completed");
    expect(claudeCalls()).toHaveLength(callsBefore);
    expect(runsOn(chat.id)).toHaveLength(1);
    expect(texts(chat.id)).toEqual(["HANG please", "Working on it", "actually summarize instead", `answer to: [${sent.message.id}] Owner (owner): actually summarize instead`]);
    await waitRun((await send(chat.id, "next")).runId!);
    expect(claudeCalls().at(-1)!.stdin).toContain("next");
    expect(claudeCalls().at(-1)!.stdin).not.toContain("summarize instead");
  });

  test("a question during a background command is answered at once; the command goes on and every answer is kept", async () => {
    const chat = newChat("claude background");
    const file = join(work, "claude-bg-done");
    const r1 = (await send(chat.id, `BACKGROUND ${file}`)).runId!;
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1));
    const sent = await send(chat.id, "how many GB?");
    expect(sent).toMatchObject({ steered: true, runId: r1 });
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1 && e.delta.includes("how many GB?")));
    expect(run(r1).status).toBe("running");
    expect(workGoing(t.daemon.runtime.liveRunSnapshot(chat.id)!.toolCalls)).toMatchObject([{ title: "fetch-model big", label: "Download the big model" }]);
    writeFileSync(file, "");
    expect((await waitRun(r1)).status).toBe("completed");
    const [, before, , , after] = transcript(chat.id);
    expect(texts(chat.id)).toEqual([`BACKGROUND ${file}`, "Download started.", "how many GB?", `answer to: [${sent.message.id}] Owner (owner): how many GB?`, "The download is done."]);
    // The command that went on is in the part of the reply in which it ended.
    expect(before!.toolCalls).toEqual([]);
    expect(after!.toolCalls.map((c) => c.status)).toEqual(["succeeded"]);
    expect(run(r1)).toMatchObject({ inputTokens: 3, outputTokens: 3 });
  });

  /** A chat in which Claude answered and has a command in the background that ends once `file` exists. */
  const inBackground = async (title: string, extra = "", thread: Record<string, unknown> = {}) => {
    const chat = t.daemon.core.createThread({ roleId: t.daemon.core.getDefaultRoleId()!, kind: "side_chat", title, ...thread });
    const file = join(work, title.replaceAll(" ", "-"));
    const r1 = t.daemon.core.sendToThread(chat.id, { authorType: "system", authorId: "test", content: `BACKGROUND ${file} ${extra}` }).runId!;
    if (!extra.includes("ENDS")) await until(() => texts(chat.id).includes("Download started."));
    return { chat, file, r1 };
  };

  test("a command that ends while Claude answers a question: the answer comes first, once, and what it says about the command last", async () => {
    const { chat, file, r1 } = await inBackground("claude ends in answer");
    const sent = await send(chat.id, "is it done? ENDS");
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1 && e.delta === "Well. "));
    writeFileSync(file, "");
    expect(await waitRun(r1)).toMatchObject({ status: "completed", summary: "The download is done." });
    expect(texts(chat.id).slice(1)).toEqual([
      "Download started.", "is it done? ENDS", `Well. \n\nanswer to: [${sent.message.id}] Owner (owner): is it done? ENDS`, "The download is done.",
    ]);
  });

  test("a step that Claude still does after the input ended comes after the answer before it", async () => {
    const { chat, file, r1 } = await inBackground("claude two steps", "TWICE");
    writeFileSync(file, "");
    expect(await waitRun(r1)).toMatchObject({ status: "completed", summary: "The other one too." });
    expect(texts(chat.id).slice(1)).toEqual(["Download started.", "The download is done.", "The other one too."]);
  });

  test("an answer is stored when it comes, and stays when the step after the command fails", async () => {
    const { chat, file, r1 } = await inBackground("claude limit", "THENFAIL");
    expect(run(r1)).toMatchObject({ status: "running", summary: "Download started." });
    writeFileSync(file, "");
    expect(await waitRun(r1)).toMatchObject({ status: "failed", error: expect.stringContaining("hit your limit") });
    expect(texts(chat.id).slice(1)).toEqual(["Download started."]);
  });

  test("a run queued behind a command that never ends starts all the same, and has the command", async () => {
    const { chat, file, r1 } = await inBackground("claude queue");
    const { length } = claudeCalls();
    const second = await send(chat.id, "then this", { delivery: "followup" });
    await until(() => texts(chat.id).some((text) => text.includes("then this") && text.startsWith("answer to:")));
    expect(run(r1).status).toBe("completed");
    expect(run(second.runId!).status).toBe("running");
    const going = () => workGoing(t.daemon.runtime.liveRunSnapshot(chat.id)!.toolCalls);
    expect(going()).toMatchObject([{ title: "fetch-model big" }]);
    const third = await send(chat.id, "and that", { delivery: "followup" });
    await until(() => texts(chat.id).some((text) => text.includes("and that") && text.startsWith("answer to:")));
    expect(run(second.runId!).status).toBe("completed");
    expect(going()).toMatchObject([{ title: "fetch-model big" }]);
    expect(claudeCalls()).toHaveLength(length);
    writeFileSync(file, "");
    expect((await waitRun(third.runId!)).status).toBe("completed");
    expect(transcript(chat.id).map((m) => m.toolCalls.map((c) => c.status)).filter((c) => c.length)).toEqual([["succeeded"]]);
    expect(transcript(chat.id).find((m) => m.toolCalls.length)!.toolCalls[0]!.background).toBeUndefined();
    expect(texts(chat.id).at(-1)).toBe("The download is done.");
    await waitRun((await send(chat.id, "next")).runId!);
    expect(claudeCalls().at(-1)!.stdin).toContain("next");
    expect(claudeCalls().at(-1)!.stdin).not.toContain("and that");
  });

  test("Stop ends a command that the run got from the one before it", async () => {
    const { chat } = await inBackground("claude queue stop");
    const runId = (await send(chat.id, "then this", { delivery: "followup" })).runId!;
    await until(() => texts(chat.id).some((text) => text.includes("then this") && text.startsWith("answer to:")));
    await t.rpc("runs.cancel", { runId });
    const saved = await until(() => transcript(chat.id).find((m) => m.toolCalls.length));
    expect(saved.runId as string).toBe(runId);
    expect(workEnded(saved.toolCalls)).toMatchObject([{ title: "fetch-model big" }]);
    await until(() => { try { process.kill(claudeCalls().at(-1)!.pid, 0); return false; } catch { return true; } });
  });

  test("a background chat whose command goes on reports its answer, once", async () => {
    const parent = newChat("claude parent");
    const { file, r1 } = await inBackground("claude worker", "", { parentThreadId: parent.id, handoff: { originRunId: newId("run"), skill: "general", effort: "low" } });
    const reports = () => texts(parent.id).filter((text) => text.startsWith("Background chat"));
    await until(() => reports().length);
    expect(reports()[0]).toMatch(/^Background chat "claude worker" \(thr_\w+\) answered\. Still running there: Download the big model\./);
    expect(reports()[0]).toEndWith("Download started.");
    writeFileSync(file, "");
    await waitRun(r1);
    await until(() => reports().length === 2);
    expect(reports()[1]).toMatch(/\) finished\.\n[^]*The download is done\.$/);
  });

  test("a background chat whose command ends while it writes reports the answers in order", async () => {
    const parent = newChat("claude parent 2");
    const { file, r1 } = await inBackground("claude worker 2", "ENDS", { parentThreadId: parent.id, handoff: { originRunId: newId("run"), skill: "general", effort: "low" } });
    writeFileSync(file, "");
    await waitRun(r1);
    const reports = () => texts(parent.id).filter((text) => text.startsWith("Background chat"));
    await until(() => reports().length === 2);
    expect(reports()[0]).toMatch(/\) answered\.\n[^]*Download started\.$/);
    expect(reports()[1]).toMatch(/\) finished\.\n[^]*The download is done\.$/);
  });

  /** The command as the chat has it. */
  const shown = (runId: string) => toolEvents(runId).at(-1)!.toolCall;

  test.each([["another agent", useAcp], ["another model", () => useClaude("opus")]])("after the owner chose %s, a message waits for the command, and Stop gives it to the new one", async (name, choose) => {
    const { chat, r1 } = await inBackground(`claude to ${name}`);
    const { length } = claudeCalls();
    expect(shown(r1).background).toBe(true);
    choose();
    const sent = await send(chat.id, "go on with this");
    expect(sent.steered).toBeUndefined();
    expect(sent.waitsFor).toMatchObject([{ title: "fetch-model big", label: "Download the big model" }]);
    // This is what makes the chat show "Your message waits for: …" with "Stop and send now".
    expect(shown(r1).background).toBe(false);
    await sleep(300);
    expect([run(r1).status, run(sent.runId!).status]).toEqual(["running", "queued"]);
    expect(texts(chat.id)).not.toContainEqual(expect.stringContaining("answer to:"));
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    const call = claudeCalls().slice(length).find(({ stdin }) => stdin.includes("go on with this"));
    expect(call?.args.join(" ")).toEqual(choose === useAcp ? undefined : expect.stringContaining("--model opus"));
    const prompt = call?.stdin ?? acpPrompts().at(-1);
    expect(prompt).toContain("go on with this");
    expect(prompt).toContain("- fetch-model big (Download the big model)\nNone of it is running any more");
  });

  test("when a background command ends while a message waits for another model, Claude finishes its closing remark first", async () => {
    const { chat, file, r1 } = await inBackground("claude closing remark", "SLOWREMARK");
    useClaude("opus");
    const sent = await send(chat.id, "go on with opus");
    expect(sent.waitsFor).toMatchObject([{ title: "fetch-model big" }]);
    writeFileSync(file, "");
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    expect(run(r1).status).toBe("completed");
    expect(texts(chat.id)).toContain("The download finished cleanly.");
    expect(claudeCalls().at(-1)!.args.join(" ")).toContain("--model opus");
  });

  test("a closing remark that keeps streaming past the time limit is still interrupted for the waiting message", async () => {
    const { chat, file, r1 } = await inBackground("claude ramble", "RAMBLE");
    useClaude("opus");
    const sent = await send(chat.id, "take over opus");
    expect(sent.waitsFor).toMatchObject([{ title: "fetch-model big" }]);
    writeFileSync(file, "");
    expect((await waitRun(sent.runId!, 15_000)).status).toBe("completed");
    expect(run(r1).status).toBe("cancelled");
    expect(claudeCalls().at(-1)!.args.join(" ")).toContain("--model opus");
  }, 20_000);

  test("a follow-up for another agent waits for the command too, and goes to the agent that is chosen when its turn comes", async () => {
    const { chat, file, r1 } = await inBackground("claude there and back");
    const { length } = claudeCalls();
    useAcp();
    const followup = await send(chat.id, "then this", { delivery: "followup" });
    await until(() => shown(r1).background === false);
    await sleep(300);
    expect([run(r1).status, run(followup.runId!).status]).toEqual(["running", "queued"]);
    // Changing back releases the waiting run into the same Claude process without another send.
    useClaude();
    await until(() => texts(chat.id).some((text) => text.startsWith("answer to:") && text.includes("then this")));
    expect(run(r1).status).toBe("completed");
    expect(shown(followup.runId!)).toMatchObject({ status: "running", background: true });
    expect(claudeCalls()).toHaveLength(length);
    writeFileSync(file, "");
    expect((await waitRun(followup.runId!)).status).toBe("completed");
  });

  test("after a model change, a background report waits behind Claude's command and changing back releases it", async () => {
    const { chat, file, r1 } = await inBackground("claude report waits");
    const { length } = claudeCalls();
    useClaude("opus");
    const report = t.daemon.core.sendToThread(chat.id, {
      authorType: "system",
      authorId: "helm-handoff",
      authorName: "Background chat",
      delivery: "followup",
      wake: true,
      content: 'Background chat "Audit" (thr_bg) finished.\n\nAll good.',
    });
    await until(() => shown(r1).background === false);
    await sleep(300);
    expect([run(r1).status, run(report.runId!).status]).toEqual(["running", "queued"]);
    useClaude();
    await until(() => texts(chat.id).some((text) => text.startsWith("answer to:") && text.includes("All good.")));
    expect(run(r1).status).toBe("completed");
    expect(shown(report.runId!)).toMatchObject({ status: "running", background: true });
    expect(claudeCalls()).toHaveLength(length);
    writeFileSync(file, "");
    expect((await waitRun(report.runId!)).status).toBe("completed");
  });

  test("while Claude only writes, a message for another agent interrupts it", async () => {
    const chat = newChat("claude to another");
    const r1 = (await send(chat.id, "HANG please")).runId!;
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1));
    useAcp();
    const sent = await send(chat.id, "you do it");
    expect(run(r1).status).toBe("cancelled");
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    expect(acpPrompts().at(-1)).toContain("you do it");
  });

  test("a message during a foreground command says what it waits for, and the turn takes it up after that", async () => {
    const chat = newChat("claude foreground");
    const file = join(work, "claude-built");
    const r1 = (await send(chat.id, `BUILD ${file}`)).runId!;
    await until(() => toolEvents(r1).length);
    const sent = await send(chat.id, "how long?");
    expect(sent.steered).toBeUndefined();
    expect(sent.waitsFor).toMatchObject([{ title: "build app", label: "Build the app" }]);
    expect(run(sent.runId!)).toMatchObject({ status: "queued", waiting: [sent.message.id] });
    writeFileSync(file, "");
    expect((await waitRun(r1)).status).toBe("completed");
    expect(run(sent.runId!)).toMatchObject({ status: "cancelled", summary: RUN_TAKEN_UP_SUMMARY });
    expect(transcript(chat.id).map((m) => [m.content, m.toolCalls.map((c) => c.status)])).toEqual([
      [`BUILD ${file}`, []], ["Building.", ["succeeded"]], ["how long?", []], [`answer to: [${sent.message.id}] Owner (owner): how long?`, []],
    ]);
  });

  test("so does one whose command starts only after it was sent", async () => {
    const chat = newChat("claude late");
    const file = join(work, "claude-built-late");
    const r1 = (await send(chat.id, `BUILD LATE ${file}`)).runId!;
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1));
    const sent = await send(chat.id, "how long?");
    expect(sent).toMatchObject({ steered: true, runId: r1 });
    const waits = await until(() => runsOn(chat.id).find((r) => r.status === "queued"));
    expect(waits.waiting as string[]).toEqual([sent.message.id]);
    writeFileSync(file, "");
    expect((await waitRun(r1)).status).toBe("completed");
    expect(run(waits.id).status).toBe("cancelled");
  });

  test.each([["during a command", "BUILD /nonexistent/never"], ["while Claude writes", "DEAF"]])("Stop answers a message that Claude has not taken up, %s", async (name, prompt) => {
    const chat = newChat(`claude stop ${name}`);
    const r1 = (await send(chat.id, prompt)).runId!;
    await until(() => prompt === "DEAF" ? events.some((e) => e.type === "message.delta" && e.runId === r1) : toolEvents(r1).length);
    const sent = await send(chat.id, "how long?");
    await t.rpc("runs.cancel", { runId: r1 });
    await until(() => texts(chat.id).at(-1) === "claude answered");
    expect(claudeCalls().at(-1)!.stdin).toContain(`[${sent.message.id}] Owner (owner): how long?`);
    await sleep(100);
    expect(runsOn(chat.id)).toHaveLength(2);
  });

  test("Stop ends the background command: the chat says so, and so does the next prompt, once", async () => {
    const chat = newChat("claude stop");
    const r1 = (await send(chat.id, `BACKGROUND ${join(work, "never")}`)).runId!;
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1));
    await t.rpc("runs.cancel", { runId: r1 });
    const saved = await until(() => transcript(chat.id).find((m) => m.runId === r1 && m.toolCalls.length));
    expect(workEnded(saved.toolCalls)).toMatchObject([{ title: "fetch-model big" }]);
    await waitRun((await send(chat.id, "go on")).runId!);
    expect(claudeCalls().at(-1)!.stdin).toContain("- fetch-model big (Download the big model)\nNone of it is running any more");
    await waitRun((await send(chat.id, "and now?")).runId!);
    expect(claudeCalls().at(-1)!.stdin).not.toContain("fetch-model");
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

test("a waiting message whose turn is stopped is read after the ones before it", async () => {
  useClaude();
  const chat = newChat("claude four wait");
  const r1 = (await send(chat.id, "HANG please")).runId!;
  await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1));
  const sent = [];
  for (const text of ["ONE", "TWO", "THREE", "FOUR"]) sent.push(await send(chat.id, text, { delivery: "followup" }));
  await t.rpc("runs.cancel", { runId: sent[3]!.runId });
  const before = claudeCalls().length;
  await t.rpc("runs.cancel", { runId: r1 });
  await waitRun(sent[2]!.runId!);
  const words = (text: string) => ["ONE", "TWO", "THREE", "FOUR"].filter((word) => text.includes(`: ${word}`));
  expect(claudeCalls().slice(before).map((call) => words(call.stdin))).toEqual([["ONE"], ["TWO"], ["THREE", "FOUR"]]);
  expect(transcript(chat.id).slice(-7).map((m) => (m.authorType === "agent" ? m.runId : m.content)) as unknown[])
    .toEqual(["ONE", sent[0]!.runId, "TWO", sent[1]!.runId, "THREE", "FOUR", sent[2]!.runId]);
});

describe("generic ACP: interrupt + immediate continuation", () => {
  beforeAll(useAcp);

  test("while only the reply is going, steer cancels the turn and runs the message at once", async () => {
    const chat = newChat("acp steer");
    const r1 = (await send(chat.id, "SLOW essay")).runId!;
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1));
    const sid = t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId;
    const sent = await send(chat.id, "make it one line");
    expect(sent).toMatchObject({ steered: true });
    expect(sent.waitsFor).toBeUndefined();
    expect(run(r1).status).toBe("cancelled");
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    const prompt = acpPrompts(sid).at(-1)!;
    expect(prompt).toContain(`[${sent.message.id}] Owner (owner): make it one line`);
    expect(prompt).not.toContain("SLOW");
    expect(transcript(chat.id).find((m) => m.runId === r1)?.content).toBe("working…");
  });

  test("with a command running, the message waits for it, and the turn is interrupted once only the reply is going", async () => {
    const chat = newChat("acp work");
    const file = join(work, "acp-done");
    const r1 = (await send(chat.id, `WORK:${file} THENWRITE`)).runId!;
    await until(() => toolEvents(r1).length);
    const sid = t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId;
    const messageId = newId("message");
    const sent = await send(chat.id, "how many GB?", { messageId });
    expect(sent.steered).toBeUndefined();
    expect(sent.waitsFor).toMatchObject([{ title: "fetch-model big", label: "Download the big model" }]);
    // Sent again because the reply was lost.
    expect(await send(chat.id, "how many GB?", { messageId })).toMatchObject({ runId: sent.runId });
    await sleep(500);
    expect(run(r1).status).toBe("running");
    expect(run(sent.runId!).status).toBe("queued");
    expect(acpCancels(sid)).toBe(0);
    writeFileSync(file, "");
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    expect(run(r1).status).toBe("cancelled");
    const saved = transcript(chat.id).find((m) => m.runId === r1)!;
    expect(saved.toolCalls.map((c) => c.status)).toEqual(["succeeded"]);
    expect(acpPrompts(sid).at(-1)).toContain("how many GB?");
    expect(acpPrompts(sid).at(-1)).not.toContain("running any more");
    expect(runsOn(chat.id)).toHaveLength(2);
  });

  test("a turn that ends with its command is not cancelled, and the waiting message runs next", async () => {
    const chat = newChat("acp work end");
    const file = join(work, "acp-end");
    const r1 = (await send(chat.id, `WORK:${file}`)).runId!;
    await until(() => toolEvents(r1).length);
    const sent = await send(chat.id, "how many GB?");
    writeFileSync(file, "");
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    expect(run(r1).status).toBe("completed");
  });

  test("a waiting message whose run is cancelled does not interrupt the turn later", async () => {
    const chat = newChat("acp changed mind");
    const file = join(work, "acp-changed-mind");
    const r1 = (await send(chat.id, `WORK:${file} THENWRITE`)).runId!;
    await until(() => toolEvents(r1).length);
    const sent = await send(chat.id, "how many GB?");
    await t.rpc("runs.cancel", { runId: sent.runId });
    writeFileSync(file, "");
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1 && e.delta.includes("Writing it all down")));
    await sleep(500);
    expect(run(r1).status).toBe("running");
    await t.rpc("runs.cancel", { runId: r1 });
  });

  test("stop and send now: the chat records what ended, and the agent is told", async () => {
    const chat = newChat("acp stop now");
    const r1 = (await send(chat.id, `WORK:${join(work, "never")}`)).runId!;
    await until(() => toolEvents(r1).length);
    const sid = t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId;
    const sent = await send(chat.id, "forget it, do this");
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await waitRun(sent.runId!)).status).toBe("completed");
    expect(workEnded(transcript(chat.id).find((m) => m.runId === r1)!.toolCalls)).toMatchObject([{ title: "fetch-model big", label: "Download the big model" }]);
    const prompt = acpPrompts(sid).at(-1)!;
    expect(prompt).toContain("forget it, do this");
    expect(prompt).toContain("- fetch-model big (Download the big model)\nNone of it is running any more");
    await waitRun((await send(chat.id, "thanks")).runId!);
    expect(acpPrompts(sid).at(-1)).not.toContain("fetch-model");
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
});

describe.each([
  ["ext", "custom", "_session/steering"],
  ["prompt", "antigravity-acp", "session/prompt"],
] as const)("ACP agent that takes messages during a turn (%s)", (steer, acpPreset, method) => {
  beforeAll(() => onHarness(useRole(template({ acpPreset, acpCommand: process.execPath, acpArgs: [MOCK_ACP, `--steer=${steer}`], model: "mock-large" })), "acp"));

  test("the question is answered while the command goes on, in the same run", async () => {
    const chat = newChat(`acp ${steer}`);
    const file = join(work, `acp-${steer}`);
    const r1 = (await send(chat.id, `WORK:${file}`)).runId!;
    await until(() => toolEvents(r1).length);
    const sid = t.daemon.runtime.acp!.sessionInfo(chat.id)!.sessionId;
    // Every mock process counts its sessions from 1.
    const cancels = acpCancels(sid);
    const sent = await send(chat.id, "how many GB?");
    expect(sent).toMatchObject({ steered: true, runId: r1 });
    expect(sent.waitsFor).toBeUndefined();
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1 && e.delta.includes("how many GB?")));
    const second = await send(chat.id, "and how long?");
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1 && e.delta.includes("and how long?")));
    expect(run(r1).status).toBe("running");
    writeFileSync(file, "");
    expect((await waitRun(r1)).status).toBe("completed");
    const frames = lines(ACP_LOG).filter((f) => f.dir === "in" && f.m.params?.sessionId === sid);
    expect(frames.filter((f) => f.m.method === method && JSON.stringify(f.m.params).includes("how many GB?"))).toHaveLength(1);
    expect(acpCancels(sid)).toBe(cancels);
    // Each answer stands under its question.
    expect(texts(chat.id)).toEqual([
      `WORK:${file}`, "Download started.",
      "how many GB?", `answer to: [${sent.message.id}] Owner (owner): how many GB?`,
      "and how long?", expect.stringContaining(`answer to: [${second.message.id}] Owner (owner): and how long?`),
    ]);
    expect(transcript(chat.id).map((m) => m.toolCalls.map((c) => c.status)).filter((c) => c.length)).toEqual([["succeeded"]]);
    expect(runsOn(chat.id)).toHaveLength(1);
    await waitRun((await send(chat.id, "thanks")).runId!);
    expect(acpPrompts(sid).at(-1)).toContain("thanks");
    expect(acpPrompts(sid).at(-1)).not.toContain("how many GB?");
  });

  test("Stop after such a message ends the command and says so", async () => {
    const chat = newChat(`acp ${steer} stop`);
    const r1 = (await send(chat.id, `WORK:${join(work, "never")}`)).runId!;
    await until(() => toolEvents(r1).length);
    await send(chat.id, "how many GB?");
    await until(() => events.some((e) => e.type === "message.delta" && e.runId === r1 && e.delta.includes("how many GB?")));
    await t.rpc("runs.cancel", { runId: r1 });
    const saved = await until(() => transcript(chat.id).find((m) => m.runId === r1 && m.toolCalls.length));
    expect(workEnded(saved.toolCalls)).toMatchObject([{ title: "fetch-model big" }]);
  });

  test("but not a question for another model: that waits for the command", async () => {
    const chat = newChat(`acp ${steer} model`);
    const file = join(work, `acp-${steer}-model`);
    const r1 = (await send(chat.id, `WORK:${file}`)).runId!;
    await until(() => toolEvents(r1).length);
    useRole(template({ acpPreset, acpCommand: process.execPath, acpArgs: [MOCK_ACP, `--steer=${steer}`], model: "mock-small" }));
    const sent = await send(chat.id, "how many GB?");
    expect(sent.waitsFor).toMatchObject([{ title: "fetch-model big" }]);
    expect(run(r1).status).toBe("running");
    writeFileSync(file, "");
    expect(await waitRun(sent.runId!)).toMatchObject({ status: "completed", model: "mock-small" });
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
    expect(texts(chat.id)).toEqual(["STREAM_HANG write a long essay", "Draft ans", "STEER: make it one line", expect.stringMatching(/^direct steered/)]);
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

  test("an earlier reply that fell to the end of a same-millisecond tie still lets the next reply stand before later waiting messages", async () => {
    resetGate();
    const chat = newChat("direct tie order");
    const r1 = (await send(chat.id, "GATED hold")).runId!;
    await until(() => run(r1).status === "running" && t.llm.requests.some((r) => JSON.stringify(r.messages).includes("GATED hold")));
    const sameMs = new Date(Date.now() + 50).toISOString();
    const laterMs = new Date(Date.parse(sameMs) + 10).toISOString();
    const s1 = t.daemon.core.sendToThread(chat.id, { authorType: "owner", authorId: "owner", content: "TIE-ONE", createdAt: sameMs, delivery: "followup" });
    const s2 = t.daemon.core.sendToThread(chat.id, { authorType: "owner", authorId: "owner", content: "TIE-TWO", createdAt: sameMs, delivery: "followup" });
    const s3 = t.daemon.core.sendToThread(chat.id, { authorType: "owner", authorId: "owner", content: "TIE-THREE", createdAt: laterMs, delivery: "followup" });
    openGate();
    expect((await waitRun(s3.runId!)).status).toBe("completed");
    const items = transcript(chat.id).map((m) => (m.authorType === "agent" ? m.runId : m.content));
    expect(items.indexOf("TIE-TWO")).toBeLessThan(items.indexOf(s2.runId!));
    expect(items.indexOf(s2.runId!)).toBeLessThan(items.indexOf("TIE-THREE"));
    expect(items.indexOf(s1.runId!)).toBeGreaterThan(-1);
  });
});
