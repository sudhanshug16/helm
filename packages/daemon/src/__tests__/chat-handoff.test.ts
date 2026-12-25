import { afterAll, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID } from "@helm/protocol";
import { routeChat } from "../agents/chat-routing";
import { cleanupDirs, startDaemon, until } from "./helpers";

afterAll(cleanupDirs);

test("one project handoff uses a separate runtime turn, returns only its answer to Main, and wakes Main once", async () => {
  const t = await startDaemon({ script: (req, i) => {
    if (req.system.includes("Complete the supplied brief")) return { text: "Three replies drafted." };
    if (!i) return { toolCalls: [{ name: "helm_handoff", input: {
      title: "Draft replies", brief: "Draft outreach for Austin", project: "outreach", effort: "medium",
    } }] };
    if (JSON.stringify(req.messages).includes("Three replies drafted.")) return { text: "Your three replies are ready." };
    return { text: "Started outreach." };
  } });
  try {
    const { core, runtime } = t.daemon;
    const project = core.createProject({ name: "Outreach" });
    const parent = runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "Prepare replies. Private parent context." });
    await runtime.waitForRun(parent.runId);
    const child = core.listThreads().items.find(thread => thread.handoff);
    expect(child).toBeDefined();
    expect(child).toMatchObject({ parentThreadId: parent.threadId });
    expect(child?.handoff).toMatchObject({ projectId: project.id, originRunId: parent.runId });
    await until(() => core.listThreadMessages(parent.threadId).items.some(m => m.content.includes("Three replies drafted.")));
    const worker = t.llm.requests.find(r => r.system.includes("Complete the supplied brief"))!;
    expect(worker.system).toContain(project.id);
    expect(worker.config.effort).toBe("medium");
    expect(JSON.stringify(worker.messages)).not.toContain("Private parent context");
    expect(core.listRuns({ threadId: child!.id }).items[0]?.status).toBe("completed");
    await until(() => core.listThreadMessages(parent.threadId).items.some(m => m.content === "Your three replies are ready."));
    expect(core.listRuns({ threadId: parent.threadId }).items).toHaveLength(2);
    expect(core.getThread(parent.threadId)?.handoff).toBeUndefined();
    const role = core.getRole(DEFAULT_MAIN_AGENT_ID)!;
    const browser = { ...child!, handoff: { ...child!.handoff!, skill: "browser" as const } };
    const routed = routeChat({ ...role, modelConfig: { provider: "openai", model: "gpt-6.2-sol" } }, browser, []);
    expect(routed.modelConfig).toMatchObject({ model: "gpt-6.1-terra", fast: true });
    expect(routed.allowedTools).toEqual(role.allowedTools);
    expect(role.modelConfig.effort).toBe("high");
  } finally { await t.stop(); }
});
