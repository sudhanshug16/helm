import { afterAll, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, formatChatDebugUri } from "@helm/protocol";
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

test("a separate chat starts work from its brief, is the task's chat, and nothing it says comes back", async () => {
  let taskId = "";
  const t = await startDaemon({ script: (req, i) => {
    const said = JSON.stringify(req.messages);
    if (said.includes("Build monthly schedules")) return { text: "Which weekdays?" };
    if (!i) return { toolCalls: [{ name: "helm_thread_create", input: { title: "Monthly schedules", taskId, brief: "Build monthly schedules" } }] };
    return { text: "Opened it." };
  } });
  try {
    const { core, runtime } = t.daemon;
    const task = core.createTask({ title: "Monthly schedules" }, { actor: "owner" });
    taskId = task.id;
    const parent = runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "do that in a separate thread" });
    await runtime.waitForRun(parent.runId);
    const chat = core.listThreads().items.find((x) => x.title === "Monthly schedules")!;
    await until(() => core.listThreadMessages(chat.id).items.some((m) => m.content === "Which weekdays?"));
    await until(() => core.listActiveRuns().length === 0);
    expect(chat).toMatchObject({ kind: "side_chat", taskId: task.id, parentThreadId: parent.threadId });
    expect(chat.handoff).toBeUndefined();
    expect(core.tasks.get(task.id)!.threadId).toBe(chat.id);
    expect(core.getThread(chat.id)!.unreadCount).toBe(1);
    expect(JSON.stringify(core.listThreadMessages(parent.threadId).items)).toContain(formatChatDebugUri({ kind: "thread", threadId: chat.id }));
    expect(core.listRuns({ threadId: parent.threadId }).items).toHaveLength(1);
    expect(core.listThreadMessages(parent.threadId).items.some((m) => m.authorType === "system")).toBe(false);
  } finally { await t.stop(); }
});

test("a worker reports back until a person writes in its chat or it is detached; then it is an ordinary chat", async () => {
  const t = await startDaemon({ script: (req, i) => {
    if (req.system.includes("Complete the supplied brief")) return { text: "Worker report." };
    if (JSON.stringify(req.messages).includes("Now do the rest")) return { text: "Only for you." };
    if (!i) return { toolCalls: [{ name: "helm_handoff", input: { title: "Worker", brief: "Look into it", project: "outreach" } }] };
    return { text: "Ok." };
  } });
  try {
    const { core, runtime, tools } = t.daemon;
    const project = core.createProject({ name: "Outreach" });
    const parent = runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "look into it" });
    await runtime.waitForRun(parent.runId);
    const reports = () => core.listThreadMessages(parent.threadId).items.filter((m) => m.authorType === "system");
    await until(() => reports().length === 1);
    await until(() => core.listActiveRuns().length === 0);
    const worker = core.listThreads().items.find((x) => x.handoff)!;
    const updates: string[] = [];
    core.subscribe((e) => { if (e.type === "thread.updated" && !e.thread.handoff) updates.push(e.thread.id); });

    const { runId } = core.sendToThread(worker.id, { content: "Now do the rest", authorType: "owner", authorId: "owner", wake: true });
    await runtime.waitForRun(runId!);
    await until(() => core.listActiveRuns().length === 0);
    expect(core.listThreadMessages(worker.id).items.some((m) => m.content === "Only for you.")).toBe(true);
    const own = core.getThread(worker.id)!;
    expect(own.handoff).toBeUndefined();
    expect(own).toMatchObject({ projectId: project.id, parentThreadId: parent.threadId });
    expect(updates).toContain(worker.id);
    expect(reports()).toHaveLength(1);

    const second = core.createThread({ title: "Worker 2", parentThreadId: parent.threadId, handoff: worker.handoff });
    await tools.invoke("helm_thread_detach", { threadId: second.id }, { roleId: DEFAULT_MAIN_AGENT_ID as never, requester: { type: "owner", id: "owner", name: "Owner" } });
    expect(core.getThread(second.id)!.handoff).toBeUndefined();
  } finally { await t.stop(); }
});
