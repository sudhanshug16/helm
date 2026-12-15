import { afterAll, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, type RunId, type ThreadId, type ThreadMessage } from "@helm/protocol";
import { z } from "zod";
import { messageOrigins, promptLines, type PromptCore } from "../acp/prompt";
import { toLlmHistory } from "../agents/runtime";
import { cleanupDirs, startDaemon, until } from "./helpers";

/**
 * Phase 3: one Helm agent, clean sub-agents. Background work is `helm_handoff`, forks are
 * `helm_thread_branch`, `helm_thread_read` only peeks, `helm_thread_send` steers. Cross-thread
 * messages share the agent's role, so origin is decided by which thread the run belongs to.
 */

afterAll(cleanupDirs);

const OWNER = { type: "owner" as const, id: "owner", name: "Owner" };
const keys = (schema: z.ZodType): string[] => Object.keys((z.toJSONSchema(schema) as { properties?: object }).properties ?? {});

test("helm_agent_* tools are gone; thread create / branch take no roleId", async () => {
  const t = await startDaemon();
  try {
    const names = t.daemon.tools.list().map((x) => x.name);
    for (const n of ["helm_agent_create", "helm_agent_message", "helm_agent_list"]) expect(names).not.toContain(n);
    for (const n of ["helm_handoff", "helm_thread_send", "helm_thread_read", "helm_thread_branch", "helm_thread_create"]) expect(names).toContain(n);
    expect(keys(t.daemon.tools.get("helm_thread_create")!.input)).not.toContain("roleId");
    expect(keys(t.daemon.tools.get("helm_thread_branch")!.input)).not.toContain("roleId");
    expect(keys(t.daemon.tools.get("helm_thread_read")!.input)).toEqual(["threadId"]);
    expect(t.daemon.tools.get("helm_thread_read")!.description).toContain("helm_thread_send");
    // A model that still asks for a removed tool gets an error, not a role clone.
    const res = await t.daemon.tools.invoke("helm_agent_create", { slug: "x", name: "X", systemInstructions: "x" }, { requester: OWNER });
    expect(res.status).not.toBe("ok");

    const created = await t.daemon.tools.invoke("helm_thread_create", { title: "side" }, { roleId: DEFAULT_MAIN_AGENT_ID as never, requester: OWNER });
    expect(created.status).toBe("ok");
    expect((created as { output: any }).output.thread.roleId).toBe(DEFAULT_MAIN_AGENT_ID);
    const ownerCreated = await t.daemon.tools.invoke("helm_thread_create", { title: "owner side" }, { requester: OWNER });
    expect((ownerCreated as { output: any }).output.thread.roleId).toBe(t.daemon.core.getDefaultRoleId());
  } finally {
    await t.stop();
  }
});

test("helm_thread_read peeks: status + only the latest (agent) message, even with 20+ messages", async () => {
  const t = await startDaemon();
  try {
    const { core } = t.daemon;
    const thread = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "busy" });
    for (let i = 0; i < 12; i++) {
      core.replyToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: `owner ${i}` });
      core.replyToThread(thread.id, { authorType: "agent", authorId: DEFAULT_MAIN_AGENT_ID, authorName: "Helm", content: `agent ${i}` });
    }
    core.replyToThread(thread.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "newest owner note" });
    const res = await t.daemon.tools.invoke("helm_thread_read", { threadId: thread.id, limit: 40 }, { requester: OWNER });
    expect(res.status).toBe("ok");
    const out = (res as { output: any }).output;
    expect(out).toMatchObject({ threadId: thread.id, title: "busy", kind: "side_chat", activeRunStatus: null, messageCount: 25 });
    expect(out.messages).toBeUndefined();
    expect(out.latestMessage.content).toBe("agent 11");
    expect(JSON.stringify(out)).not.toContain("agent 10");
    expect(JSON.stringify(out)).not.toContain("owner 0");

    // No agent reply yet: falls back to the latest message overall.
    const fresh = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "fresh" });
    core.replyToThread(fresh.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "first" });
    core.replyToThread(fresh.id, { authorType: "owner", authorId: "owner", authorName: "Owner", content: "second" });
    const peek = ((await t.daemon.tools.invoke("helm_thread_read", { threadId: fresh.id }, { requester: OWNER })) as { output: any }).output;
    expect(peek).toMatchObject({ messageCount: 2, latestMessage: { content: "second" } });
  } finally {
    await t.stop();
  }
});

test("helm_thread_branch forks history into a parallel thread of the same agent; later steering into the fork is incoming", async () => {
  const t = await startDaemon({ script: [{ text: "first answer" }, { text: "fork answer" }] });
  try {
    const { core, runtime } = t.daemon;
    const parent = runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "plan the launch" });
    await runtime.waitForRun(parent.runId);
    const history = core.threads.transcript(parent.threadId);
    const reply = history.find((m) => m.authorType === "agent")!;
    const res = await t.daemon.tools.invoke("helm_thread_branch", { threadId: parent.threadId, messageId: reply.id, title: "alt plan" }, { requester: OWNER });
    expect(res.status).toBe("ok");
    const out = (res as { output: any }).output;
    const fork = out.thread;
    expect(fork).toMatchObject({ title: "alt plan", parentThreadId: parent.threadId, branchFromMessageId: reply.id, roleId: core.getThread(parent.threadId)!.roleId });
    expect(fork.handoff).toBeUndefined();
    expect(out.copiedMessages).toBe(history.length);
    const copied = core.threads.transcript(fork.id);
    expect(copied.map((m) => m.content)).toEqual(history.map((m) => m.content));

    // The parent (same role, its own run) steers the fork after it was created.
    await Bun.sleep(5);
    core.sendToThread(fork.id, {
      authorType: "agent", authorId: DEFAULT_MAIN_AGENT_ID, authorName: "Helm", runId: parent.runId as RunId, content: "try a cheaper option", wake: false,
    });
    const role = core.getRole(DEFAULT_MAIN_AGENT_ID)!;
    const forkThread = core.getThread(fork.id)!;
    const { origin } = messageOrigins(core, role, forkThread);
    const all = core.threads.transcript(fork.id);
    expect(origin(all.find((m) => m.content === "first answer")!)).toBe("own");
    expect(origin(all.at(-1)!)).toBe("same_role_elsewhere");
    const llm = JSON.stringify(toLlmHistory(all, role, forkThread, core));
    expect(llm).toContain(`from another thread ${parent.threadId}): try a cheaper option`);
    const lines = promptLines({ history: all, role, thread: forkThread }, { fresh: false, lastMessageId: copied.at(-1)!.id }, core);
    expect(lines.join("\n")).toContain("try a cheaper option");
  } finally {
    await t.stop();
  }
});

/** A pure fixture: parent thread + handoff child, both the same role. */
function crossThreadFixture() {
  const role = { id: "agt_helm" } as never as { id: import("@helm/protocol").AgentId };
  const runs = new Map<string, { threadId: string }>([["run_parent", { threadId: "thr_parent" }], ["run_child", { threadId: "thr_child" }]]);
  const core = { runs: { get: (id: string) => runs.get(id) }, getThread: (id: string) => ({ id }) } as never as PromptCore;
  let seq = 0;
  const msg = (threadId: string, content: string, extra: Partial<ThreadMessage> = {}) =>
    ({ id: `msg_${String(++seq).padStart(3, "0")}`, threadId, authorType: "agent", authorId: "agt_helm", authorName: "Helm", content, attachments: [], toolCalls: [], createdAt: `2026-01-01T00:00:0${seq}.000Z`, ...extra }) as ThreadMessage;
  return { role, core, msg };
}

test("returnHandoff into the parent is an incoming message in toLlmHistory and promptLines, not a self-reply", () => {
  const { role, core, msg } = crossThreadFixture();
  const parent = { id: "thr_parent" } as never as import("@helm/protocol").Thread;
  const history = [
    msg("thr_parent", "check the dashboard", { authorType: "owner", authorId: "owner", authorName: "Owner" }),
    msg("thr_parent", "Started a background check.", { runId: "run_parent" as RunId }),
    msg("thr_parent", "**Dashboard**\n\nAll green.", { runId: "run_child" as RunId }),
  ];
  const llm = toLlmHistory(history, role as never, parent, core);
  expect(llm.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  expect(JSON.stringify(llm.at(-1))).toContain("from another thread thr_child");
  expect(JSON.stringify(llm.at(-1))).toContain("All green.");
  // A live harness session already has its own reply; the handoff result is still delivered.
  const lines = promptLines({ history, role, thread: parent }, { fresh: false, lastMessageId: history[0]!.id }, core);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("(agent, from another thread thr_child): **Dashboard**");
});

test("helm_thread_send from the parent into a sub-agent is delivered as an incoming steering message", () => {
  const { role, core, msg } = crossThreadFixture();
  const child = { id: "thr_child" } as never as import("@helm/protocol").Thread;
  const history = [
    msg("thr_child", "Read #ops", { authorType: "owner", authorId: "owner", authorName: "Owner" }),
    msg("thr_child", "Reading…", { runId: "run_child" as RunId }),
    msg("thr_child", "Stop, only the last hour", { runId: "run_parent" as RunId }),
  ];
  const llm = toLlmHistory(history, role as never, child, core);
  expect(llm.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
  expect(JSON.stringify(llm.at(-1))).toContain("from another thread thr_parent): Stop, only the last hour");
  const lines = promptLines({ history, role, thread: child }, { fresh: false, lastMessageId: history[0]!.id, interrupted: true }, core);
  expect(lines.some((l) => l.includes("(agent, from another thread thr_parent): Stop, only the last hour"))).toBe(true);
  expect(lines.some((l) => l.includes("Reading…"))).toBe(false);
});

test("a fork's own copied history stays own, but the source thread's later steering is incoming", () => {
  const runs = new Map<string, { threadId: string }>([["run_src", { threadId: "thr_src" }], ["run_fork", { threadId: "thr_fork" }]]);
  const core = {
    runs: { get: (id: string) => runs.get(id) },
    getThread: (id: string) => (id === "thr_fork"
      ? { id, parentThreadId: "thr_src" as ThreadId, branchFromMessageId: "msg_b" as never, createdAt: "2026-01-01T00:00:05.000Z" }
      : { id }),
  };
  const role = { id: "agt_helm" } as never;
  const m = (content: string, runId: string, createdAt: string) =>
    ({ id: `msg_${content}`, threadId: "thr_fork", authorType: "agent", authorId: "agt_helm", authorName: "Helm", content, runId, attachments: [], toolCalls: [], createdAt }) as never as ThreadMessage;
  const { origin } = messageOrigins(core as never, role, { id: "thr_fork" } as never);
  expect(origin(m("copied", "run_src", "2026-01-01T00:00:01.000Z"))).toBe("own");
  expect(origin(m("steer", "run_src", "2026-01-01T00:00:09.000Z"))).toBe("same_role_elsewhere");
  expect(origin(m("mine", "run_fork", "2026-01-01T00:00:09.000Z"))).toBe("own");
});

test("helm_handoff with skill browser: browser-locked worker, no nesting, answer auto-returns to the parent", async () => {
  let nested: unknown;
  const t = await startDaemon({ script: (req, i) => {
    if (req.system.includes("Complete the supplied brief")) return { text: "Inbox has 3 unread." };
    if (!i) return { toolCalls: [{ name: "helm_handoff", input: { title: "Check inbox", brief: "Open the mail tab and count unread", skill: "browser" } }] };
    return { text: "Started." };
  } });
  try {
    const { core, runtime } = t.daemon;
    const parent = runtime.dispatch({ agent: DEFAULT_MAIN_AGENT_ID, content: "How many unread mails?" });
    await runtime.waitForRun(parent.runId);
    const child = core.listThreads().items.find((x) => x.handoff)!;
    expect(child).toMatchObject({ parentThreadId: parent.threadId, roleId: core.getThread(parent.threadId)!.roleId, handoff: { skill: "browser" } });
    await until(() => core.listThreadMessages(parent.threadId).items.some((m) => m.content.includes("Inbox has 3 unread.")));

    const worker = t.llm.requests.find((r) => r.system.includes("Complete the supplied brief"))!;
    const tools = worker.tools.map((x) => x.name);
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.every((n) => n.startsWith("helm_browser_") || n === "skill_read")).toBe(true);
    expect(tools).not.toContain("helm_handoff");
    expect(JSON.stringify(worker.messages)).not.toContain("How many unread mails?");

    // The returned answer is an incoming message for the parent's next turn, not a self-reply.
    const role = core.getRole(DEFAULT_MAIN_AGENT_ID)!;
    const parentThread = core.getThread(parent.threadId)!;
    const history = core.threads.transcript(parent.threadId);
    const returned = history.find((m) => m.content.includes("Inbox has 3 unread."))!;
    expect(messageOrigins(core, role, parentThread).origin(returned)).toBe("same_role_elsewhere");
    expect(JSON.stringify(toLlmHistory(history, role, parentThread, core))).toContain(`from another thread ${child.id}`);

    // Nested handoffs are refused inside the worker thread.
    const childRun = core.listRuns({ threadId: child.id }).items[0]!;
    nested = await t.daemon.tools.invoke("helm_handoff", { title: "x", brief: "y" }, {
      roleId: child.roleId, runId: childRun.id, threadId: child.id as ThreadId, requester: OWNER,
    });
    expect((nested as { status: string }).status).not.toBe("ok");
  } finally {
    await t.stop();
  }
});
