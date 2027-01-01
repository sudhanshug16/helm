import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { ACP_DEFAULT_ALLOWED_TOOLS, helmAgentTemplate, type AgentRoleTemplate, type ModelConfig, type ToolCall } from "@helm/protocol";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

/**
 * A chat that moves laptop -> cloud -> laptop. The laptop's harness session is resumed, so its next prompt must
 * carry what the cloud pod wrote and did, including what only arrives in the sync right before the turn.
 */

const work = mkdtempSync(join(tmpdir(), "helm-missed-"));
const BIN = join(work, "bin");
const LOGS = { codex: join(work, "codex.log"), acp: join(work, "acp.log"), claude: join(work, "claude.log") };

/** `claude -p --output-format stream-json` stand-in: logs stdin and args, answers at once. HANG streams, then takes a while to stop. */
const MOCK_CLAUDE = String.raw`
import { appendFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("2.1.341 (Claude Code)"); process.exit(0); }
const text = await new Response(Bun.stdin.stream()).text();
appendFileSync(process.env.MOCK_CLAUDE_LOG, JSON.stringify({ args, text }) + "\n");
const at = (name) => args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined;
const out = (o) => process.stdout.write(JSON.stringify({ ...o, session_id: at("--session-id") ?? at("--resume") }) + "\n");
out({ type: "system", subtype: "init", model: "mock" });
if (text.includes("HANG")) {
  process.on("SIGINT", () => setTimeout(() => process.exit(130), 300));
  out({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial" } } });
  await new Promise((r) => setTimeout(r, 30_000));
}
out({ type: "assistant", message: { id: "m1", role: "assistant", content: [{ type: "text", text: "laptop answer" }] } });
out({ type: "result", subtype: "success", is_error: false, result: "laptop answer", total_cost_usd: 0 });
`;

const lines = (path: string): any[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const sent = (path: string, method: string): any[] => lines(path).filter((f) => f.dir === "in" && f.m?.method === method).map((f) => f.m.params);
const joined = (blocks: { text?: string }[]): string => blocks.map((b) => b.text ?? "").join("\n");

const HARNESSES: Record<string, { config: Partial<ModelConfig>; prompts: () => string[] }> = {
  "claude-cli": { config: { acpPreset: "claude-acp" }, prompts: () => lines(LOGS.claude).map((c) => c.text) },
  "codex-app-server": { config: { acpPreset: "codex-acp", model: "mock-large" }, prompts: () => sent(LOGS.codex, "turn/start").map((p) => joined(p.input)) },
  acp: {
    config: { acpPreset: "custom", acpCommand: process.execPath, acpArgs: [join(import.meta.dir, "fixtures", "mock-acp-agent.ts")], model: "mock-large" },
    prompts: () => sent(LOGS.acp, "session/prompt").map((p) => joined(p.prompt)),
  },
};

const template = (modelConfig: Partial<ModelConfig>, systemInstructions = "You are Helm."): AgentRoleTemplate => ({
  ...helmAgentTemplate(),
  systemInstructions,
  modelConfig: { provider: "acp", model: "default", acpCwd: work, ...modelConfig } as ModelConfig,
  allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
});

let t: TestDaemon;
let cloud: HelmCore;
/** What the Hub sync right before a turn brings in. */
let beforeTurn: () => void = () => {};

beforeAll(async () => {
  mkdirSync(BIN, { recursive: true });
  const script = join(work, "mock-claude.ts");
  writeFileSync(script, MOCK_CLAUDE);
  for (const [name, path] of [["claude", script], ["codex", join(import.meta.dir, "fixtures", "mock-codex-app-server.ts")]] as const) {
    writeFileSync(join(BIN, name), `#!/bin/sh\nexec "${process.execPath}" "${path}" "$@"\n`);
    chmodSync(join(BIN, name), 0o755);
  }
  t = await startDaemon({
    env: { PATH: `${BIN}:${process.env.PATH ?? ""}`, HOME: work, MOCK_CODEX_LOG: LOGS.codex, MOCK_ACP_LOG: LOGS.acp, MOCK_CLAUDE_LOG: LOGS.claude },
  });
  t.daemon.hubSync.prepareForAgentTurn = async () => {
    await Bun.sleep(5);
    beforeTurn();
  };
  cloud = new HelmCore();
  cloud.registerPod({
    id: cloud.podId, name: "cloud", baseUrl: "http://127.0.0.1:1",
    capabilities: { os: "linux", arch: "x64", browsers: [], hasAndroidControl: false, hasT3: false, labels: [] },
  });
});

afterAll(async () => {
  await t.stop();
  cloud.close();
  cleanupDirs();
  rmSync(work, { recursive: true, force: true });
});

const pull = (into: HelmCore, from: HelmCore) => expect(into.pullFrom(from).rejected).toEqual([]);

/** One finished turn of the chat on the cloud pod. */
function answerOnCloud(threadId: string, content: string, toolCalls: ToolCall[] = []): void {
  const run = cloud.startRun({ agentId: cloud.getDefaultRoleId()!, threadId, targetPodId: cloud.podId });
  cloud.updateRunStatus(run.id, "running");
  cloud.replyToThread(threadId, { content, authorType: "agent", authorId: run.agentId, authorName: "Helm", runId: run.id, toolCalls });
  cloud.updateRunStatus(run.id, "completed");
}

async function ask(threadId: string, content: string): Promise<void> {
  const { runId } = await t.rpc("threads.send", { threadId, content });
  expect(await t.daemon.runtime.waitForRun(runId)).toMatchObject({ status: "completed" });
}

/** An event that wakes the chat, queued behind whatever runs there. */
const event = (threadId: string, content: string): string =>
  t.daemon.core.sendToThread(threadId, { authorType: "system", authorId: "github", authorName: "GitHub", content, delivery: "followup", wake: true }).runId!;

describe.each(Object.entries(HARNESSES))("%s", (name, { config, prompts }) => {
  test("a file attached on another machine is fetched before the prompt, and a resumed session hears what is still on its way", async () => {
    const { core, hubSync, attachments } = t.daemon;
    core.upsertRole({ role: template(config) });
    const chat = core.createThread({ title: "Chat with files" });
    await ask(chat.id, "first question");
    const pdf = attachments.save({ bytes: new Uint8Array([1, 2, 3]), name: "report.pdf" });
    const { path } = attachments.get(pdf.id)!;
    renameSync(path, `${path}.elsewhere`);
    const { fetchAttachments, turnNotice } = hubSync;
    hubSync.fetchAttachments = async (messages) => {
      if (messages.some((m) => m.attachments.some((a) => a.id === pdf.id))) renameSync(`${path}.elsewhere`, path);
    };
    hubSync.turnNotice = () => "NOTICE data.csv is still to be downloaded";
    try {
      const { runId } = await t.rpc("threads.send", { threadId: chat.id, content: "read this", attachments: [pdf] });
      expect(await t.daemon.runtime.waitForRun(runId)).toMatchObject({ status: "completed" });
    } finally {
      Object.assign(hubSync, { fetchAttachments, turnNotice });
    }
    const prompt = prompts().at(-1)!;
    expect(prompt).toContain(`saved at: ${path}`);
    expect(prompt).toContain("[system] NOTICE data.csv is still to be downloaded");
    expect(prompt).not.toContain("first question");
  });

  test("a resumed session gets what another pod wrote and did, once, whenever it arrives", async () => {
    const { core, runtime } = t.daemon;
    expect(runtime.harnessFor(core.upsertRole({ role: template(config) }).role)).toBe(name as never);
    const chat = core.createThread({ title: "Moving chat" });
    await ask(chat.id, "first question");
    const own = core.threads.transcript(chat.id).find((m) => m.authorType === "agent")!;
    const session = runtime.acp?.sessionInfo(chat.id)?.sessionId;

    // The chat goes on in the cloud, and the laptop learns of it only in the sync right before its next turn.
    pull(cloud, core);
    answerOnCloud(chat.id, "cloud answer", [
      { id: "c1", tool: "acp.execute", input: { title: "Bash", input: { command: "git push" } }, output: "RAW_OUTPUT", status: "succeeded" },
    ]);
    beforeTurn = () => pull(core, cloud);
    await ask(chat.id, "second question");
    beforeTurn = () => {};
    const second = prompts().at(-1)!;
    expect(second).toContain('(agent, you, your earlier reply on another machine "cloud"): cloud answer');
    expect(second).toContain('- acp.execute title: Bash, input: {"command":"git push"}');
    expect(second).toContain("second question");
    // Its own first turn is still in its context, and outputs stay out.
    for (const text of ["first question", own.id, "RAW_OUTPUT"]) expect(second).not.toContain(text);

    // Written before the laptop's next turn, synced after it: older than the last message the session read.
    pull(cloud, core);
    answerOnCloud(chat.id, "late cloud answer");
    await Bun.sleep(5);
    await ask(chat.id, "third question");
    expect(prompts().at(-1)).not.toContain("late cloud answer");
    pull(core, cloud);
    await ask(chat.id, "fourth question");
    const fourth = prompts().at(-1)!;
    expect(fourth).toContain("late cloud answer");
    for (const text of ["second question", "third question", ": cloud answer"]) expect(fourth).not.toContain(text);
    expect(runtime.acp?.sessionInfo(chat.id)?.sessionId).toBe(session!);
  }, 30_000);

  test("two messages that arrive during the sync each get their own turn", async () => {
    const { core } = t.daemon;
    core.upsertRole({ role: template(config) });
    const chat = core.createThread({ title: "Two events" });
    const before = prompts().length;
    const runs = [event(chat.id, "EVENT-ONE"), event(chat.id, "EVENT-TWO")];
    for (const id of runs) expect(await t.daemon.runtime.waitForRun(id)).toMatchObject({ status: "completed" });
    const [one, two, ...rest] = prompts().slice(before);
    expect(rest).toEqual([]);
    expect(one).toContain("EVENT-ONE");
    expect(one).not.toContain("EVENT-TWO");
    expect(two).toContain("EVENT-TWO");
    expect(two).not.toContain("EVENT-ONE");
  }, 20_000);
});

test("follow-ups queued behind a busy run each deliver their own message, also when one is stopped", async () => {
  const { core, runtime } = t.daemon;
  core.upsertRole({ role: template(HARNESSES.acp!.config) });
  const { prompts } = HARNESSES.acp!;
  const chat = core.createThread({ title: "Busy" });
  const before = prompts().length;
  const busy = event(chat.id, "SLOW job");
  await until(() => prompts().length === before + 1);
  const one = event(chat.id, "SLOW EVENT-ONE");
  const two = event(chat.id, "EVENT-TWO");
  await t.rpc("runs.cancel", { runId: busy });
  await until(() => prompts().length === before + 2);
  expect(prompts().at(-1)).toContain("EVENT-ONE");
  expect(prompts().at(-1)).not.toContain("EVENT-TWO");
  await until(() => runtime.liveMessages().some((m) => m.runId === one && m.text));
  await t.rpc("runs.cancel", { runId: one });
  expect(await runtime.waitForRun(two)).toMatchObject({ status: "completed" });
  expect(prompts()).toHaveLength(before + 3);
  expect(prompts().at(-1)).toContain("EVENT-TWO");
  expect(prompts().at(-1)).not.toContain("EVENT-ONE");
}, 20_000);

/** The texts in `prompt`, in the order it has them. */
const order = (prompt: string, ...texts: string[]): string[] => {
  for (const text of texts) expect(prompt).toContain(text);
  return [...texts].sort((a, b) => prompt.indexOf(a) - prompt.indexOf(b));
};
const streaming = (runId: string) => until(() => t.daemon.runtime.liveMessages().some((m) => m.runId === runId && m.text));

test("two steering messages sent while Claude is still stopping keep their order", async () => {
  const { core, runtime } = t.daemon;
  core.upsertRole({ role: template(HARNESSES["claude-cli"]!.config) });
  const chat = core.createThread({ title: "Steered twice" });
  const first = await t.rpc("threads.send", { threadId: chat.id, content: "HANG job" });
  await streaming(first.runId);
  const red = await t.rpc("threads.send", { threadId: chat.id, content: "OWNER-1 use red" });
  await Bun.sleep(20);
  const blue = await t.rpc("threads.send", { threadId: chat.id, content: "OWNER-2 no, use blue" });
  expect(blue.runId).toBe(red.runId);
  expect(await runtime.waitForRun(red.runId)).toMatchObject({ status: "completed" });
  // The stopped turn's text is stored after both messages, but answers neither.
  expect(core.threads.transcript(chat.id).map((m) => m.content)).toEqual(["HANG job", "partial", "OWNER-1 use red", "OWNER-2 no, use blue", "laptop answer"]);
  expect(order(HARNESSES["claude-cli"]!.prompts().at(-1)!, "OWNER-2", "OWNER-1")).toEqual(["OWNER-1", "OWNER-2"]);
}, 20_000);

test.each(["acp", "codex-app-server"])("%s: an owner who steers after an event was queued has the last word", async (name) => {
  const { core, runtime } = t.daemon;
  const { config, prompts } = HARNESSES[name]!;
  core.upsertRole({ role: template(config) });
  const chat = core.createThread({ title: "Event, then owner" });
  const busy = event(chat.id, "SLOW NOSTEER job");
  await streaming(busy);
  const one = event(chat.id, "EVENT-ONE");
  const two = event(chat.id, "EVENT-TWO");
  await t.rpc("threads.send", { threadId: chat.id, content: "OWNER ignore events" });
  expect(await runtime.waitForRun(one)).toMatchObject({ status: "completed" });
  expect(await runtime.waitForRun(two)).toMatchObject({ status: "completed" });
  const [forOne, forTwo] = prompts().slice(-2);
  expect(order(forOne!, "OWNER", "EVENT-ONE")).toEqual(["EVENT-ONE", "OWNER"]);
  expect(forOne).not.toContain("EVENT-TWO");
  // The first run took the owner's message, so the second has only its own.
  expect(forTwo).toContain("EVENT-TWO");
  for (const text of ["OWNER", "EVENT-ONE"]) expect(forTwo).not.toContain(text);
}, 20_000);

test("a steering message whose queued run is stopped reaches the next run, still as the newest", async () => {
  const { core, runtime } = t.daemon;
  core.upsertRole({ role: template(HARNESSES["claude-cli"]!.config) });
  const chat = core.createThread({ title: "Steered, then stopped" });
  const busy = event(chat.id, "HANG job");
  await streaming(busy);
  const one = event(chat.id, "EVENT-ONE");
  const two = event(chat.id, "EVENT-TWO");
  const sent = await t.rpc("threads.send", { threadId: chat.id, content: "OWNER ignore events" });
  expect(sent.runId).toBe(one);
  await t.rpc("runs.cancel", { runId: one });
  expect(await runtime.waitForRun(two)).toMatchObject({ status: "completed" });
  expect(order(HARNESSES["claude-cli"]!.prompts().at(-1)!, "OWNER", "EVENT-TWO")).toEqual(["EVENT-TWO", "OWNER"]);
}, 20_000);

test("a message steered into the running turn is not put after the event that waited behind that turn", async () => {
  const { core, runtime } = t.daemon;
  core.upsertRole({ role: helmAgentTemplate() });
  const asked: string[][] = [];
  t.llm.setScript(async (req) => {
    asked.push(req.messages.map((m) => JSON.stringify(m.content)));
    const n = asked.length;
    if (n === 1) await new Promise((_, reject) => req.signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    return { text: `answer ${n}` };
  });
  const chat = core.createThread({ title: "Direct, steered" });
  const busy = event(chat.id, "first job");
  await until(() => asked.length === 1);
  const one = event(chat.id, "EVENT-ONE");
  expect(await t.rpc("threads.send", { threadId: chat.id, content: "OWNER use blue" })).toMatchObject({ runId: busy, steered: true });
  expect(await runtime.waitForRun(one)).toMatchObject({ status: "completed" });
  expect(asked).toHaveLength(3);
  expect(order(asked[2]!.join("\n"), "EVENT-ONE", "answer 2", "OWNER")).toEqual(["OWNER", "answer 2", "EVENT-ONE"]);
  // In the chat, the answer stands below the message it took in.
  expect(core.threads.transcript(chat.id).map((m) => m.content)).toEqual(["first job", "EVENT-ONE", "OWNER use blue", "answer 2", "answer 3"]);
});

test("a direct-API follow-up reads its own message last, and not the one queued behind it", async () => {
  const { core, runtime } = t.daemon;
  core.upsertRole({ role: helmAgentTemplate() });
  const asked: { role: string; text: string }[][] = [];
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  t.llm.setScript(async (req) => {
    asked.push(req.messages.map((m) => ({ role: m.role, text: JSON.stringify(m.content) })));
    const n = asked.length;
    if (n === 1) await held;
    return { text: `answer ${n}` };
  });
  const chat = core.createThread({ title: "Direct" });
  event(chat.id, "first job");
  await until(() => asked.length === 1);
  await Bun.sleep(5);
  const runs = [event(chat.id, "EVENT-ONE")];
  await Bun.sleep(5);
  runs.push(event(chat.id, "EVENT-TWO"));
  release();
  for (const id of runs) expect(await runtime.waitForRun(id)).toMatchObject({ status: "completed" });
  expect(asked).toHaveLength(3);
  expect(JSON.stringify(asked[1])).not.toContain("EVENT-TWO");
  for (const [i, text] of [[1, "EVENT-ONE"], [2, "EVENT-TWO"]] as const) {
    expect(asked[i]!.at(-1)).toMatchObject({ role: "user", text: expect.stringContaining(text) });
    expect(asked[i]!.at(-2)).toMatchObject({ role: "assistant", text: expect.stringContaining(`answer ${i}`) });
  }
  // Each answer stands under its own message, not under the ones that waited.
  expect(core.threads.transcript(chat.id).map((m) => m.content)).toEqual(["first job", "answer 1", "EVENT-ONE", "answer 2", "EVENT-TWO", "answer 3"]);
});

test("a harness run queued behind another reads what arrived while it waited", async () => {
  const { core, runtime } = t.daemon;
  core.upsertRole({ role: template(HARNESSES.acp!.config) });
  const chat = core.createThread({ title: "Queued" });
  const first = await t.rpc("threads.send", { threadId: chat.id, content: "SLOW job" });
  await until(() => HARNESSES.acp!.prompts().some((p) => p.includes("SLOW job")));
  const next = await t.rpc("threads.send", { threadId: chat.id, content: "and then this", delivery: "followup" });
  expect(next.runId).not.toBe(first.runId);
  await Bun.sleep(50);
  pull(cloud, core);
  answerOnCloud(chat.id, "written while it waited");
  pull(core, cloud);
  await t.rpc("runs.cancel", { runId: first.runId });
  expect(await runtime.waitForRun(next.runId)).toMatchObject({ status: "completed" });
  expect(HARNESSES.acp!.prompts().at(-1)).toContain("written while it waited");
}, 20_000);

test("a run stopped, or a role changed, by the sync right before the turn takes effect on that turn", async () => {
  const { core, runtime } = t.daemon;
  core.upsertRole({ role: template(HARNESSES["claude-cli"]!.config) });
  const chat = core.createThread({ title: "Changed elsewhere" });
  pull(cloud, core);
  beforeTurn = () => {
    cloud.upsertRole({ role: template(HARNESSES["claude-cli"]!.config, "NEW INSTRUCTIONS FROM THE CLOUD") });
    pull(core, cloud);
  };
  await ask(chat.id, "hello");
  expect(lines(LOGS.claude).at(-1).args.join("\n")).toContain("NEW INSTRUCTIONS FROM THE CLOUD");

  const before = lines(LOGS.claude).length;
  beforeTurn = () => {
    pull(cloud, core);
    for (const run of cloud.listActiveRuns()) if (run.threadId === chat.id) cloud.updateRunStatus(run.id, "cancelled");
    pull(core, cloud);
  };
  const { runId } = await t.rpc("threads.send", { threadId: chat.id, content: "never mind" });
  expect(await runtime.waitForRun(runId)).toMatchObject({ status: "cancelled" });
  await Bun.sleep(50);
  expect(lines(LOGS.claude)).toHaveLength(before);
  beforeTurn = () => {};
});

test("a run that another pod took over during the sync, or while it waited its turn, does not run here too", async () => {
  const { core, runtime } = t.daemon;
  core.upsertRole({ role: helmAgentTemplate() });
  const asked: string[] = [];
  let release = () => {};
  const held = new Promise<void>((r) => (release = r));
  t.llm.setScript(async (req) => {
    asked.push(JSON.stringify(req.messages));
    if (asked.length === 1) await held;
    return { text: "answered here" };
  });
  const takeOver = (threadId: string, model?: string) => {
    pull(cloud, core);
    if (model) cloud.upsertRole({ role: { ...helmAgentTemplate(), modelConfig: { ...helmAgentTemplate().modelConfig, model } } });
    const run = cloud.listActiveRuns().find((r) => r.threadId === threadId && r.status === "queued")!;
    // Nothing moves a run yet, so write the change another pod would send.
    (cloud.runs as any).ctx.oplog.commit("agent_runs", run.id, "patch", { pod_id: cloud.podId });
    pull(core, cloud);
  };
  const settled = (runId: string) => until(() => !(runtime as any).active.has(runId));

  // While it waits behind another run.
  const chat = core.createThread({ title: "Taken over" });
  const first = await t.rpc("threads.send", { threadId: chat.id, content: "first" });
  await until(() => asked.length === 1);
  const waiting = await t.rpc("threads.send", { threadId: chat.id, content: "second", delivery: "followup" });
  await Bun.sleep(50);
  takeOver(chat.id);
  release();
  expect(await runtime.waitForRun(first.runId)).toMatchObject({ status: "completed" });
  await settled(waiting.runId);
  expect(core.runs.get(waiting.runId)).toMatchObject({ status: "queued", podId: cloud.podId });

  // During the sync, which also changes the model: this pod leaves the run's record alone.
  const other = core.createThread({ title: "Taken over in the sync" });
  beforeTurn = () => takeOver(other.id, "another-model");
  const moved = await t.rpc("threads.send", { threadId: other.id, content: "third" });
  const { model } = core.runs.get(moved.runId)!;
  await settled(moved.runId);
  beforeTurn = () => {};
  expect(core.getRole(core.getDefaultRoleId()!)!.modelConfig.model).toBe("another-model");
  expect(core.runs.get(moved.runId)).toMatchObject({ status: "queued", podId: cloud.podId, model });
  expect(asked).toHaveLength(1);
}, 20_000);
