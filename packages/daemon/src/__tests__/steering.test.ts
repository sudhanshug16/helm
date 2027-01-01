import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { ACP_DEFAULT_ALLOWED_TOOLS, type AgentRole, type AgentRoleTemplate, type HelmStreamEvent, type RunId, type ThreadId, type ThreadMessage, type ToolCall, helmAgentTemplate } from "@helm/protocol";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { markSeen, messageOrigins, newCursor, promptLines } from "../acp/prompt";
import { finalizeCancelledToolCalls, statusAfterCancel } from "../agents/tool-call-stream";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const HELM_ROLE = helmAgentTemplate();

/**
 * Steering a running agent from another thread (same role on both sides, as in a parent chat and
 * its background subtask), cancelled turns keeping their streamed output, and prompt cursors.
 */

const MOCK_AGENT = join(import.meta.dir, "fixtures", "mock-acp-agent.ts");
const work = mkdtempSync(join(tmpdir(), "helm-steering-"));
const LOG = join(work, "acp.log");

let t: TestDaemon;
let acpRole: AgentRole;
let directRole: AgentRole;
const events: HelmStreamEvent[] = [];

const acpTemplate: AgentRoleTemplate = {
  slug: "helm",
  name: "Helm",
  description: "Same role on parent and child threads",
  kind: "permanent",
  defaultDomain: "engineering",
  systemInstructions: "You orchestrate.",
  modelConfig: { provider: "acp", model: "mock-large", acpCommand: process.execPath, acpArgs: [MOCK_AGENT], acpCwd: work, acpPreset: "custom" },
  allowedTools: [...ACP_DEFAULT_ALLOWED_TOOLS],
  allowedMcpServers: [],
  autoArchiveSideChats: true,
  isDefaultPack: false,
};

type Frame = { dir: "in" | "out"; m: { method?: string; params?: any } };
const prompts = (sessionId?: string): string[] =>
  (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Frame) : [])
    .filter((f) => f.dir === "in" && f.m.method === "session/prompt" && (!sessionId || f.m.params.sessionId === sessionId))
    .map((f) => (f.m.params.prompt as { text?: string }[]).map((b) => b.text ?? "").join("\n"));
const sessionOf = (threadId: string) => t.daemon.runtime.acp?.sessionInfo(threadId)?.sessionId;
const transcript = (threadId: string) => t.daemon.core.threads.transcript(threadId);
const toolEvents = (runId: string) =>
  events.filter((e): e is Extract<HelmStreamEvent, { type: "message.tool_call" }> => e.type === "message.tool_call" && e.runId === runId);

async function ownerSend(threadId: string, content: string): Promise<string> {
  return (await t.rpc("threads.send", { threadId, content })).runId as string;
}

/** A parent thread of the same role with one completed run (its run id marks messages it sends). */
async function parentThread(role: AgentRole): Promise<{ threadId: string; runId: string }> {
  const parent = t.daemon.core.createThread({ roleId: role.id, kind: "side_chat", title: "parent" });
  const runId = await ownerSend(parent.id, "hi from the owner");
  expect((await t.daemon.runtime.waitForRun(runId)).status).toBe("completed");
  return { threadId: parent.id, runId };
}

/** Post as the same role from the parent's run, exactly like `helm_thread_send` / `helm_thread_reply` do. */
function postFromParent(threadId: string, role: AgentRole, parentRunId: string, content: string, wake = false) {
  return t.daemon.core.sendToThread(threadId, {
    authorType: "agent", authorId: role.id, authorName: role.name, runId: parentRunId as RunId, content, wake,
  });
}

beforeAll(async () => {
  t = await startDaemon({
    env: { PATH: process.env.PATH ?? "", HOME: work, MOCK_ACP_LOG: LOG },
    script: async (req, index) => {
      const asked = JSON.stringify(req.messages);
      if (asked.includes("HANG_AFTER_TOOL")) {
        // Iteration 1 runs a tool; iteration 2 streams part of an answer and hangs until cancelled.
        if (!asked.includes("tool_result")) return { toolCalls: [{ id: "toolu_list", name: "helm_task_list", input: {} }] };
        req.onTextDelta?.("Half an ans");
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) resolve();
          req.signal?.addEventListener("abort", () => resolve(), { once: true });
        });
        throw new Error("aborted");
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

describe("prompt helpers", () => {
  const role = { id: "agt_1" } as Pick<AgentRole, "id">;
  const runs = new Map<string, { threadId: string; podId?: string }>([["run_own", { threadId: "thr_c" }], ["run_cloud", { threadId: "thr_c", podId: "pod_cloud" }], ["run_parent", { threadId: "thr_p" }], ["run_fork_src", { threadId: "thr_src" }]]);
  const stored = new Map<string, ToolCall[]>();
  const core = {
    podId: "pod_here",
    podName: (id: string) => (id === "pod_cloud" ? "cloud" : undefined),
    runs: { get: (id: string) => runs.get(id) },
    threads: { getMessage: (id: string) => ({ toolCalls: stored.get(id) ?? [] }) },
    getThread: (id: string) => (id === "thr_fork" ? { id, parentThreadId: "thr_src", branchFromMessageId: "msg_x" } : { id }),
  } as any;
  const msg = (id: string, content: string, extra: Partial<ThreadMessage> = {}) =>
    ({ id, threadId: "thr_c", authorType: "agent", authorId: "agt_1", authorName: "Orchestrator", content, attachments: [], toolCalls: [], createdAt: "", ...extra }) as ThreadMessage;

  test("own replies are only this thread's (or its fork source's) runs; same-role messages from elsewhere are incoming", () => {
    const { origin } = messageOrigins(core, role, { id: "thr_c" });
    expect(origin(msg("msg_1", "a", { runId: "run_own" as RunId }))).toBe("own");
    expect(origin(msg("msg_2", "b", { runId: "run_parent" as RunId }))).toBe("same_role_elsewhere");
    expect(origin(msg("msg_3", "c"))).toBe("same_role_elsewhere");
    expect(origin(msg("msg_4", "d", { authorId: "agt_other" }))).toBe("other");
    expect(origin(msg("msg_5", "e", { authorType: "owner", authorId: "owner" }))).toBe("other");
    // Unknown run (pruned / remote): cannot prove it foreign.
    expect(origin(msg("msg_6", "f", { runId: "run_gone" as RunId }))).toBe("own");
    // A fork's copied history keeps the source thread's run ids: still the agent's own replies.
    expect(messageOrigins(core, role, { id: "thr_fork" }).origin(msg("msg_7", "g", { runId: "run_fork_src" as RunId }))).toBe("own");
  });

  test("follow-up prompts keep same-role steering messages and label them; never a bare Continue", () => {
    const history = [
      msg("msg_1", "M1 owner asks", { authorType: "owner", authorId: "owner", authorName: "Owner" }),
      msg("msg_2", "my earlier answer", { runId: "run_own" as RunId }),
      msg("msg_3", "URGENT: stop", { runId: "run_parent" as RunId }),
    ];
    const cursor = { seen: new Set(["msg_1"]), runs: new Set(["run_own"]) };
    const lines = promptLines({ history, role, thread: { id: "thr_c" } }, cursor, core);
    expect(lines).toEqual(["[msg_3] Orchestrator (agent, from another thread thr_p): URGENT: stop"]);
    const fresh = promptLines({ history, role, thread: { id: "thr_c" } }, newCursor(), core);
    expect(fresh).toEqual([
      "[msg_1] Owner (owner): M1 owner asks",
      "[msg_2] Orchestrator (agent, you): my earlier answer",
      "[msg_3] Orchestrator (agent, from another thread thr_p): URGENT: stop",
    ]);
    const interrupted = promptLines({ history: history.slice(0, 2), role, thread: { id: "thr_c" } }, { ...cursor, interrupted: true }, core);
    expect(interrupted[0]).toMatch(/previous turn was stopped/);
    expect(interrupted.at(-1)).toBe("[system] Continue.");
  });

  test("a session gets every own reply it did not produce itself, marked with the pod it was made on and what it did there", () => {
    const thread = { id: "thr_c" as ThreadId };
    const calls = (n: number, status: ToolCall["status"] = "succeeded"): ToolCall[] =>
      Array.from({ length: n }, (_, i) => ({ id: `c${i}`, tool: "acp.execute", input: { title: "Bash", input: { command: `step ${i}` } }, output: "SECRET_OUTPUT", status }));
    stored.set("msg_3", calls(2));
    stored.set("msg_4", calls(1, "failed"));
    const history = [
      msg("msg_1", "ask", { authorType: "owner", authorId: "owner", authorName: "Owner" }),
      msg("msg_2", "answered here", { runId: "run_own" as RunId }),
      msg("msg_3", "answered there", { runId: "run_cloud" as RunId }),
      // Stopped there before it wrote anything.
      msg("msg_4", "", { runId: "run_cloud" as RunId }),
      msg("msg_5", "answered here by another harness", { runId: "run_other_harness" as RunId }),
    ];
    const session = { seen: new Set(["msg_1"]), runs: new Set(["run_own"]) };
    const there = 'Orchestrator (agent, you, your earlier reply on another machine "cloud")';
    const lines = promptLines({ history, role, thread }, session, core);
    expect(lines).toEqual([
      `[msg_3] ${there}: answered there\n[Tools you used there]\n- acp.execute title: Bash, input: {"command":"step 0"}\n- acp.execute title: Bash, input: {"command":"step 1"}`,
      `[msg_4] ${there}: [Tools you used there]\n- acp.execute title: Bash, input: {"command":"step 0"} (failed)`,
      "[msg_5] Orchestrator (agent, you): answered here by another harness",
    ]);
    // The transcript a fresh session starts from says it too.
    expect(promptLines({ history, role, thread }, newCursor(), core)).toEqual([
      "[msg_1] Owner (owner): ask", "[msg_2] Orchestrator (agent, you): answered here", ...lines,
    ]);
    markSeen(session, history);
    expect(promptLines({ history, role, thread }, session, core)).toEqual(["[system] Continue."]);

    // Long work stays compact: the newest calls, across the whole prompt.
    stored.set("msg_3", calls(150));
    const long = promptLines({ history, role, thread }, newCursor(), core).join("\n");
    expect(long.match(/- acp\.execute/g)).toHaveLength(100);
    expect(long).toContain("- …51 earlier calls");
    expect(long).toContain("step 149");
    expect(long).not.toContain("SECRET_OUTPUT");

    // Past the limit a reply still says that it used tools, or one that holds nothing else would vanish.
    stored.set("msg_3", calls(30));
    stored.set("msg_4", calls(30));
    const newest = msg("msg_6", "newest there", { runId: "run_cloud" as RunId });
    stored.set("msg_6", calls(100));
    expect(promptLines({ history: [...history, newest], role, thread }, { seen: new Set(["msg_1"]), runs: new Set(["run_own"]) }, core).slice(0, 2)).toEqual([
      `[msg_3] ${there}: answered there\n[Tools you used there]\n- …30 earlier calls not listed`,
      `[msg_4] ${there}: [Tools you used there]\n- …30 earlier calls not listed`,
    ]);
    stored.clear();
  });

  test("a message that lands before the last one a session read is still delivered; a steered one is not repeated", () => {
    const say = (id: string) => msg(id, `text ${id}`, { authorType: "owner", authorId: "owner", authorName: "Owner" });
    const session = newCursor();
    // m4 was steered into the turn, m3 was posted during it but never delivered, m1 synced in later.
    markSeen(session, [say("m2")], ["m4"]);
    const lines = promptLines({ history: ["m1", "m2", "m3", "m4"].map(say), role, thread: { id: "thr_c" } }, session, core);
    expect(lines).toEqual(["[m1] Owner (owner): text m1", "[m3] Owner (owner): text m3"]);
  });

  test("finalizeCancelledToolCalls settles in-flight calls as stopped and keeps finished ones", () => {
    const out = finalizeCancelledToolCalls([
      { id: "a", tool: "x", input: {}, status: "succeeded", startedAt: "t0", finishedAt: "t1" },
      { id: "b", tool: "x", input: {}, status: "running", startedAt: "t0" },
      { id: "c", tool: "x", input: {}, status: "pending", startedAt: "t0" },
      { id: "d", tool: "x", input: {}, status: "blocked", startedAt: "t0" },
    ], "t9");
    expect(out.map((c) => c.status)).toEqual(["succeeded", "stopped", "stopped", "blocked"]);
    expect(out[1]).toEqual({ id: "b", tool: "x", input: {}, status: "stopped", startedAt: "t0", finishedAt: "t9" });
    expect(out[0]).toEqual({ id: "a", tool: "x", input: {}, status: "succeeded", startedAt: "t0", finishedAt: "t1" });
  });

  test("a call the harness reports as failed after its turn was cancelled was stopped; one that failed before did fail", () => {
    expect(statusAfterCancel("failed", "running")).toBe("stopped");
    expect(statusAfterCancel("failed", undefined)).toBe("stopped");
    expect(statusAfterCancel("failed", "failed")).toBe("failed");
    expect(statusAfterCancel("succeeded", "running")).toBe("succeeded");
  });
});

// Helm is the one agent: each block configures it for the harness it exercises.
const useAcp = () => { acpRole = t.daemon.core.upsertRole({ role: acpTemplate }).role; };
const useDirect = () => { directRole = t.daemon.core.upsertRole({ role: HELM_ROLE }).role; };

describe("ACP: same-role steering and cancelled turns", () => {
  beforeAll(useAcp);
  test("a same-role message from the parent thread reaches the child's reused session (not '[system] Continue.')", async () => {
    const parent = await parentThread(acpRole);
    const child = t.daemon.core.createThread({ roleId: acpRole.id, kind: "side_chat", title: "child" });
    expect((await t.daemon.runtime.waitForRun(await ownerSend(child.id, "start the subtask"))).status).toBe("completed");
    const sid = sessionOf(child.id)!;
    const sent = postFromParent(child.id, acpRole, parent.runId, "URGENT from parent: use a background tab", true);
    expect((await t.daemon.runtime.waitForRun(sent.runId!)).status).toBe("completed");
    const prompt = prompts(sid).at(-1)!;
    expect(prompt).toContain(`[${sent.message.id}] Helm (agent, from another thread ${parent.threadId}): URGENT from parent: use a background tab`);
    expect(prompt).not.toContain("[system] Continue.");
    expect(prompt).not.toContain("start the subtask");
  });

  test("case A: Stop keeps streamed text + tool calls; the next turn gets the message that arrived meanwhile", async () => {
    const parent = await parentThread(acpRole);
    const child = t.daemon.core.createThread({ roleId: acpRole.id, kind: "side_chat", title: "case A" });
    expect((await t.daemon.runtime.waitForRun(await ownerSend(child.id, "warm up"))).status).toBe("completed");
    const sid = sessionOf(child.id)!;
    const r1 = await ownerSend(child.id, "M1 SLOWTOOLS refund the order");
    await until(() => toolEvents(r1).find((e) => e.toolCall.status === "running" && (e.toolCall.input as any)?.title?.includes("snapshot")));
    const m2 = postFromParent(child.id, acpRole, parent.runId, "M2 owner changed their mind: stop").message;
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await t.daemon.runtime.waitForRun(r1)).status).toBe("cancelled");
    const saved = await until(() => transcript(child.id).find((m) => m.runId === r1));
    expect(saved.content).toBe("Driving the browser.");
    expect(saved.id).toBe(toolEvents(r1)[0]!.messageId);
    expect(saved.toolCalls.map((c) => [c.input && (c.input as any).title, c.status])).toEqual([
      ["helm_browser_action click", "succeeded"],
      ["helm_browser_action snapshot", "stopped"],
    ]);
    expect(transcript(child.id).filter((m) => m.runId === r1)).toHaveLength(1);
    expect(t.daemon.core.runs.get(r1)?.status).toBe("cancelled");
    await until(() => !t.daemon.runtime.acp?.busy(child.id));

    const r2 = t.daemon.core.startRun({ agentId: acpRole.id, threadId: child.id as ThreadId }).id;
    expect((await t.daemon.runtime.waitForRun(r2)).status).toBe("completed");
    const prompt = prompts(sid).at(-1)!;
    expect(prompt).toContain(`[${m2.id}]`);
    expect(prompt).toContain("M2 owner changed their mind: stop");
    expect(prompt).toContain("previous turn was stopped");
    expect(prompt).not.toContain("M1 SLOWTOOLS");
    expect(prompt).not.toContain("Driving the browser.");
  });

  test("case B: a turn cancelled before any output does not skip its unanswered message", async () => {
    const child = t.daemon.core.createThread({ roleId: acpRole.id, kind: "side_chat", title: "case B" });
    const r1 = await ownerSend(child.id, "M1 SILENT please answer");
    await until(() => sessionOf(child.id) && prompts(sessionOf(child.id)).length === 1);
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await t.daemon.runtime.waitForRun(r1)).status).toBe("cancelled");
    await until(() => !t.daemon.runtime.acp?.busy(child.id));
    expect(transcript(child.id).some((m) => m.runId === r1)).toBe(false);
    const m1 = transcript(child.id).find((m) => m.content.startsWith("M1 SILENT"))!;
    const r2 = t.daemon.core.startRun({ agentId: acpRole.id, threadId: child.id as ThreadId }).id;
    expect((await t.daemon.runtime.waitForRun(r2)).status).toBe("completed");
    const all = prompts(sessionOf(child.id));
    expect(all).toHaveLength(2);
    expect(all[1]).toContain(`[${m1.id}] Owner (owner): M1 SILENT please answer`);
    // The session already has Helm's context: it is not re-sent.
    expect(all[1]).not.toContain("<helm-context>");
  });
});

describe("helm_thread_send", () => {
  beforeAll(useAcp);
  const invoke = (input: Record<string, unknown>, from: { threadId: string; runId: string }) =>
    t.daemon.tools.invoke("helm_thread_send", input, {
      roleId: acpRole.id,
      runId: from.runId as RunId,
      threadId: from.threadId as ThreadId,
      requester: { type: "owner", id: "owner", name: "Owner" },
    });

  test("interrupt: true cancels the running turn and immediately runs a new one with the steering message", async () => {
    const parent = await parentThread(acpRole);
    const child = t.daemon.core.createThread({ roleId: acpRole.id, kind: "side_chat", title: "interrupt" });
    expect((await t.daemon.runtime.waitForRun(await ownerSend(child.id, "warm up"))).status).toBe("completed");
    const sid = sessionOf(child.id)!;
    const r1 = await ownerSend(child.id, "SLOWTOOLS keep clicking");
    await until(() => toolEvents(r1).some((e) => e.toolCall.status === "running"));

    const res = await invoke({ threadId: child.id, content: "STOP: owner says use a background tab", interrupt: true }, parent);
    expect(res.status).toBe("ok");
    const out = (res as { output: any }).output;
    const r2 = out.runId as string;
    expect(typeof r2).toBe("string");
    expect(r2).not.toBe(r1);
    expect(out.interruptedRunIds).toEqual([r1]);
    expect(out.queuedBehindActiveRun).toBe(false);
    expect(t.daemon.core.runs.get(r1)?.status).toBe("cancelled");
    expect((await t.daemon.runtime.waitForRun(r2)).status).toBe("completed");
    const prompt = prompts(sid).at(-1)!;
    expect(prompt).toContain(`(agent, from another thread ${parent.threadId}): STOP: owner says use a background tab`);
    expect(prompt).toContain("- helm_browser_action snapshot\nNone of it is running any more");
    expect(prompt).not.toContain("SLOWTOOLS");
    // The interrupted turn's streamed work stays in the transcript.
    expect(transcript(child.id).find((m) => m.runId === r1)?.toolCalls).toHaveLength(2);
  });

  test("without interrupt the message queues behind the running turn, and says so", async () => {
    const parent = await parentThread(acpRole);
    const child = t.daemon.core.createThread({ roleId: acpRole.id, kind: "side_chat", title: "queued" });
    const r1 = await ownerSend(child.id, "SLOWTOOLS long job");
    await until(() => toolEvents(r1).some((e) => e.toolCall.status === "running"));
    const res = await invoke({ threadId: child.id, content: "FYI: also check the invoice" }, parent);
    const out = (res as { output: any }).output;
    const r2 = out.runId as string;
    expect(out.interruptedRunIds).toEqual([]);
    expect(out.queuedBehindActiveRun).toBe(true);
    expect(t.daemon.core.runs.get(r2)?.status).toBe("queued");
    await t.rpc("runs.cancel", { runId: r1 });
    expect((await t.daemon.runtime.waitForRun(r2)).status).toBe("completed");
    expect(prompts(sessionOf(child.id)).at(-1)).toContain("FYI: also check the invoice");
  });
});

describe("direct-API runtime", () => {
  beforeAll(useDirect);
  test("same-role messages from another thread are user turns, not the agent's own assistant turns", async () => {
    const parent = await parentThread(directRole);
    const child = t.daemon.core.createThread({ roleId: directRole.id, kind: "side_chat", title: "direct child" });
    expect((await t.daemon.runtime.waitForRun(await ownerSend(child.id, "start"))).status).toBe("completed");
    const sent = postFromParent(child.id, directRole, parent.runId, "URGENT: switch approach", true);
    expect((await t.daemon.runtime.waitForRun(sent.runId!)).status).toBe("completed");
    const req = t.llm.requests.at(-1)!;
    const last = req.messages.at(-1)!;
    expect(last.role).toBe("user");
    expect(JSON.stringify(last.content)).toContain(`(agent, from another thread ${parent.threadId}): URGENT: switch approach`);
    // The child's own earlier reply stays an assistant turn.
    expect(req.messages.some((m) => m.role === "assistant" && JSON.stringify(m.content).includes("direct reply"))).toBe(true);
  });

  test("Stop mid-answer persists the streamed text and earlier tool calls under the live message id", async () => {
    const thread = t.daemon.core.createThread({ roleId: directRole.id, kind: "side_chat", title: "direct cancel" });
    const runId = await ownerSend(thread.id, "HANG_AFTER_TOOL please");
    const delta = await until(() => events.find((e): e is Extract<HelmStreamEvent, { type: "message.delta" }> => e.type === "message.delta" && e.runId === runId));
    await t.rpc("runs.cancel", { runId });
    const saved = await until(() => transcript(thread.id).find((m) => m.runId === runId));
    expect(saved.id).toBe(delta.messageId);
    expect(saved.content).toBe("Half an ans");
    expect(saved.toolCalls).toEqual([expect.objectContaining({ id: "toolu_list", tool: "helm_task_list", status: "succeeded" })]);
    await Bun.sleep(50);
    expect(transcript(thread.id).filter((m) => m.runId === runId)).toHaveLength(1);
    expect(t.daemon.core.runs.get(runId)?.status).toBe("cancelled");
  });
});
