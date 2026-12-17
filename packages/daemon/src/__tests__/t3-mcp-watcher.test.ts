import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import type { ToolContext } from "../agents/tool-registry";
import { detectT3McpServers } from "../integrations/t3-code";
import { T3McpWatcher, t3HasSettledRun, t3LatestReply, t3RunOutcome, t3ThreadPullRequest, t3ThreadStillActive } from "../integrations/t3-mcp-watcher";
import type { McpCallResult } from "../tools/mcp-client";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

const text = (value: unknown): McpCallResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
type Call = { server: string; tool: string; args: Record<string, unknown> };
type Handler = (call: Call) => McpCallResult | Promise<McpCallResult>;

function fakeMcp(handler: Handler) {
  const calls: Call[] = [];
  return {
    calls,
    callTool: async (server: string, tool: string, args: Record<string, unknown> = {}) => {
      const call = { server, tool, args };
      calls.push(call);
      return handler(call);
    },
  };
}

const READ = text({ messages: [
  { role: "assistant", position: 9, text: "Merged PR #42 and CI is green." },
  { role: "user", position: 8, text: "please merge" },
  { role: "assistant", position: 5, text: "older reply" },
] });

describe("T3McpWatcher", () => {
  const cores: HelmCore[] = [];
  const watchers: T3McpWatcher[] = [];
  afterEach(async () => {
    for (const w of watchers.splice(0)) await w.stop();
    for (const c of cores.splice(0)) c.close();
  });

  function setup(handler: Handler, opts: { maxRetries?: number; ttlMs?: number } = {}) {
    const core = new HelmCore({ seedDefaults: true });
    cores.push(core);
    const roleId = core.getDefaultRoleId()!;
    const thread = core.createThread({ roleId, kind: "side_chat", title: "Ship it" });
    const mcp = fakeMcp(handler);
    const make = () => {
      const watcher = new T3McpWatcher({ core, mcp, waitTimeoutMs: 5, backoffMs: 1, maxBackoffMs: 2, pollDelayMs: 0, ...opts });
      watchers.push(watcher);
      return watcher;
    };
    return { core, thread, mcp, make };
  }

  const systemMessages = (core: HelmCore, threadId: string) =>
    core.threads.listMessages(threadId, { limit: 200 }).items.filter((m) => m.authorId === "t3-mcp-watcher");

  test("keeps waiting across timeouts and wakes the Helm thread exactly once with the latest reply", async () => {
    let waits = 0;
    const { core, thread, mcp, make } = setup(({ tool }) => {
      if (tool === "t3_thread_wait") return text(++waits < 3 ? { status: "running", timedOut: true } : { status: "completed" });
      return READ;
    });
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code_jalebi", t3ThreadId: "t3-thr", t3RunId: "run-1", link: "https://t3.test/t/1", helmThreadId: thread.id });
    // A duplicate registration reuses the active loop.
    expect(watcher.watch({ serverName: "t3code_jalebi", t3ThreadId: "t3-thr", t3RunId: "run-1", helmThreadId: thread.id }).deduped).toBe(true);
    await watcher.settled(watch.id);
    expect(waits).toBe(3);
    expect(mcp.calls[0]).toEqual({ server: "t3code_jalebi", tool: "t3_thread_wait", args: { threadId: "t3-thr", runId: "run-1", timeoutMs: 5, untilDelegatedWorkSettled: true } });
    expect(mcp.calls.at(-1)).toEqual({ server: "t3code_jalebi", tool: "t3_thread_read", args: { threadId: "t3-thr", limit: 3, maxCharsPerItem: 8000 } });
    expect(watcher.get(watch.id)).toMatchObject({ status: "completed", attempts: 3 });
    const posted = systemMessages(core, thread.id);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.authorType).toBe("system");
    expect(posted[0]!.content).toContain("https://t3.test/t/1");
    expect(posted[0]!.content).toContain("completed");
    expect(posted[0]!.content).toContain("Merged PR #42 and CI is green.");
  });

  test("waiting_input settles the watch and tells Helm the run needs input", async () => {
    const { core, thread, make } = setup(({ tool }) => tool === "t3_thread_wait" ? text({ status: "running", pendingQuestion: { text: "Which branch?" } }) : READ);
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", environmentId: "env-1", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    expect(watcher.get(watch.id)!.status).toBe("completed");
    expect(systemMessages(core, thread.id)[0]!.content).toContain("waiting_input");
  });

  test("a failed T3 run is reported as failed; a failed read still wakes Helm", async () => {
    const { core, thread, make } = setup(({ tool }) => {
      if (tool === "t3_thread_wait") return text({ run: { status: "failed" } });
      throw new Error("read broke");
    });
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    expect(watcher.get(watch.id)!.status).toBe("failed");
    const posted = systemMessages(core, thread.id);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.content).toContain("failed");
  });

  test("retries transient MCP errors with backoff, then fails after the bounded limit", async () => {
    let attempts = 0;
    const { core, thread, make } = setup(({ tool }) => {
      if (tool === "t3_thread_wait") {
        attempts++;
        throw new Error("socket hang up");
      }
      return READ;
    }, { maxRetries: 2 });
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    expect(attempts).toBe(3);
    expect(watcher.get(watch.id)!.status).toBe("failed");
    expect(systemMessages(core, thread.id)[0]!.content).toContain("socket hang up");
  });

  test("recovers after a transient error", async () => {
    let attempts = 0;
    const { core, thread, make } = setup(({ tool }) => {
      if (tool === "t3_thread_wait") {
        if (++attempts === 1) throw new Error("reset");
        return text({ status: "idle" });
      }
      return READ;
    });
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    expect(watcher.get(watch.id)!.status).toBe("completed");
    expect(systemMessages(core, thread.id)).toHaveLength(1);
  });

  test("resumes watching rows from SQLite after a restart", async () => {
    let finish = false;
    const { core, thread, mcp, make } = setup(({ tool }) => {
      if (tool === "t3_thread_wait") return text(finish ? { status: "completed" } : { status: "running", timedOut: true });
      return READ;
    });
    const first = make();
    first.start();
    const { watch } = first.watch({ serverName: "t3code", t3ThreadId: "t3-thr", helmThreadId: thread.id });
    await until(() => mcp.calls.length >= 2);
    await first.stop();
    expect(first.get(watch.id)!.status).toBe("watching");
    expect(systemMessages(core, thread.id)).toHaveLength(0);

    finish = true;
    const second = make();
    second.start();
    await until(() => second.get(watch.id)!.status === "completed");
    await second.settled(watch.id);
    expect(systemMessages(core, thread.id)).toHaveLength(1);
  });

  test("expired watches are marked timed_out without calling T3", async () => {
    const { core, thread, mcp, make } = setup(() => text({ status: "running" }), { ttlMs: -1 });
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    expect(watcher.get(watch.id)!.status).toBe("timed_out");
    expect(mcp.calls).toHaveLength(0);
    expect(systemMessages(core, thread.id)).toHaveLength(1);
  });

  test("skips archived Helm threads", async () => {
    const { core, thread, make } = setup(({ tool }) => tool === "t3_thread_wait" ? text({ status: "completed" }) : READ);
    core.archiveThread(thread.id);
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    expect(watcher.get(watch.id)!.status).toBe("completed");
    expect(systemMessages(core, thread.id)).toHaveLength(0);
  });

  test("a settled wait with a follow-up run on t3_thread_read keeps watching that run", async () => {
    let reads = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const { core, thread, mcp, make } = setup(async ({ tool, args }) => {
      if (tool === "t3_thread_wait") {
        if (args.runId === "run-2") await gate;
        return text({ status: "completed", runId: args.runId });
      }
      // First read: run-1 is done but it spawned run-2. Second read: everything settled.
      return ++reads === 1
        ? text({ thread: { activeRunId: "run-2", status: "running", recentRuns: [{ id: "run-2", status: "running" }, { id: "run-1", status: "completed" }] } })
        : text({ thread: { status: "idle", recentRuns: [{ id: "run-2", status: "completed" }] }, messages: [{ role: "assistant", text: "All done after follow-up." }] });
    });
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", t3RunId: "run-1", helmThreadId: thread.id });
    await until(() => mcp.calls.some((c) => c.tool === "t3_thread_wait" && c.args.runId === "run-2"));
    expect(watcher.get(watch.id)).toMatchObject({ status: "watching", t3RunId: "run-2" });
    expect(systemMessages(core, thread.id)).toHaveLength(0);
    // Re-registering the follow-up run reuses the same watch instead of starting a second loop.
    expect(watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", t3RunId: "run-2", helmThreadId: thread.id })).toMatchObject({ deduped: true, watch: { id: watch.id } });
    release();
    await watcher.settled(watch.id);
    const waits = mcp.calls.filter((c) => c.tool === "t3_thread_wait");
    expect(waits.map((c) => c.args.runId)).toEqual(["run-1", "run-2"]);
    expect(watcher.get(watch.id)).toMatchObject({ status: "completed", t3RunId: "run-2" });
    const posted = systemMessages(core, thread.id);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.content).toContain("All done after follow-up.");
  });

  for (const [label, busy] of [
    ["waiting_for_children", { thread: { status: "idle", workState: "waiting_for_children" } }],
    ["pendingBackgroundTasks", { thread: { status: "idle", pendingBackgroundTasks: [{ id: "bg-1" }] } }],
    ["blockedOnThreadWait", { thread: { status: "idle", blockedOnThreadWait: true } }],
  ] as const) {
    test(`does not wake Helm while t3_thread_read shows ${label}`, async () => {
      let reads = 0;
      const { core, thread, make } = setup(({ tool }) => {
        if (tool === "t3_thread_wait") return text({ status: "completed" });
        return ++reads < 3 ? text(busy) : text({ thread: { status: "idle", recentRuns: [{ id: "run-1", status: "completed" }] }, messages: [{ role: "assistant", text: "finished" }] });
      });
      const watcher = make();
      watcher.start();
      const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", t3RunId: "run-1", helmThreadId: thread.id });
      await watcher.settled(watch.id);
      expect(reads).toBe(3);
      expect(watcher.get(watch.id)!.status).toBe("completed");
      expect(systemMessages(core, thread.id)).toHaveLength(1);
    });
  }

  test("an immediate idle before the run shows up is rechecked instead of waking Helm", async () => {
    let waits = 0;
    const { core, thread, mcp, make } = setup(({ tool }) => {
      if (tool === "t3_thread_wait") return text({ status: "idle" });
      waits = mcp.calls.filter((c) => c.tool === "t3_thread_wait").length;
      return waits < 2
        ? text({ thread: { status: "idle", recentRuns: [] } })
        : text({ thread: { status: "idle", recentRuns: [{ id: "run-1", status: "completed" }] }, messages: [{ role: "assistant", text: "ok" }] });
    });
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    expect(mcp.calls.filter((c) => c.tool === "t3_thread_wait")).toHaveLength(2);
    expect(systemMessages(core, thread.id)).toHaveLength(1);
  });

  test("a genuinely empty idle thread still settles after a bounded number of rechecks", async () => {
    const { core, thread, mcp, make } = setup(({ tool }) => text(tool === "t3_thread_wait" ? { status: "idle" } : { thread: { status: "idle", recentRuns: [] } }));
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    expect(mcp.calls.filter((c) => c.tool === "t3_thread_wait")).toHaveLength(4);
    expect(watcher.get(watch.id)!.status).toBe("completed");
    expect(systemMessages(core, thread.id)).toHaveLength(1);
  });

  test("wakes Helm as a followup, never steering an active run", async () => {
    const { core, thread, make } = setup(({ tool }) => tool === "t3_thread_wait" ? text({ status: "completed" }) : READ);
    const sends: Record<string, unknown>[] = [];
    const original = core.sendToThread.bind(core);
    core.sendToThread = ((id: string, input: Parameters<HelmCore["sendToThread"]>[1]) => {
      sends.push(input as unknown as Record<string, unknown>);
      return original(id, input);
    }) as HelmCore["sendToThread"];
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ authorType: "system", authorId: "t3-mcp-watcher", authorName: "T3 Code", delivery: "followup", wake: true });
    // System notes never mark the thread unread; Helm's reply will.
    expect(core.getThread(thread.id)?.unreadCount ?? 0).toBe(0);
  });

  test("payload helpers", () => {
    expect(t3RunOutcome({ status: "running", timedOut: true })).toBeUndefined();
    expect(t3RunOutcome({ resultRun: { status: "cancelled" } })).toEqual({ watch: "cancelled", t3Status: "cancelled" });
    expect(t3RunOutcome({ status: "waiting_input" })).toEqual({ watch: "completed", t3Status: "waiting_input" });
    expect(t3LatestReply({ messages: [{ role: "assistant", content: [{ type: "text", text: "hi" }] }] })).toBe("hi");
    // Active signals keep a wait open.
    expect(t3RunOutcome({ status: "completed", timedOut: true })).toBeUndefined();
    expect(t3RunOutcome({ status: "completed", workState: "waiting_for_children" })).toBeUndefined();
    expect(t3RunOutcome({ resultRun: { status: "completed", workState: "working" } })).toBeUndefined();
    expect(t3RunOutcome({ status: "completed", blockedOnThreadWait: true })).toBeUndefined();
    expect(t3RunOutcome({ status: "completed", thread: { blockedOnThreadWait: true } })).toBeUndefined();
    expect(t3RunOutcome({ status: "completed", pendingBackgroundTasks: [{ id: "bg" }] })).toBeUndefined();
    expect(t3RunOutcome({ status: "completed", thread: { pendingBackgroundTasks: [{ id: "bg" }] } })).toBeUndefined();
    expect(t3RunOutcome({ status: "completed", pendingBackgroundTasks: [] })).toEqual({ watch: "completed", t3Status: "completed" });
    expect(t3RunOutcome({ resultRun: { status: "completed" }, thread: { activeRunId: "run-2" } })).toBeUndefined();
    for (const status of ["running", "queued", "preparing", "starting", "waiting"]) {
      expect(t3RunOutcome({ resultRun: { status: "completed" }, thread: { status } })).toBeUndefined();
    }
    // ...unless the thread is waiting on the user, which should wake Helm.
    expect(t3RunOutcome({ thread: { status: "waiting", waitingForInput: true } })).toEqual({ watch: "completed", t3Status: "waiting_input" });
    expect(t3RunOutcome({ thread: { status: "running", pendingApproval: { id: "a" } } })).toEqual({ watch: "completed", t3Status: "waiting_input" });

    expect(t3ThreadStillActive({ thread: { activeRunId: "run-2" } }, "run-1")).toBe(true);
    expect(t3ThreadStillActive({ thread: { status: "starting" } })).toBe(true);
    expect(t3ThreadStillActive({ thread: { workState: "working" } })).toBe(true);
    expect(t3ThreadStillActive({ thread: { latestRunId: "run-3", recentRuns: [{ id: "run-3", status: "queued" }] } }, "run-1")).toBe(true);
    expect(t3ThreadStillActive({ thread: { status: "idle", recentRuns: [{ id: "run-1", status: "completed" }] } }, "run-1")).toBe(false);
    expect(t3ThreadStillActive({ thread: { status: "running", waitingForInput: true } })).toBe(false);
    expect(t3HasSettledRun({ thread: { recentRuns: [{ id: "run-1", status: "completed" }] } }, "run-1")).toBe(true);
    expect(t3HasSettledRun({ thread: { recentRuns: [{ id: "run-1", status: "starting" }] } })).toBe(false);
  });
});

describe("T3 Code MCP delegation", () => {
  let t: TestDaemon | undefined;
  afterEach(async () => {
    await t?.stop();
    t = undefined;
    cleanupDirs();
  });

  test("detects T3 Code MCP servers by name, url, or cached tools", () => {
    const servers = [
      { id: "t3code_jalebi", name: "" },
      { id: "remote", name: "T3 Code (vps)" },
      { id: "other", name: "Other", url: "https://x.test/t3-code/mcp" },
      { id: "plain", name: "Plain" },
      { id: "tooly", name: "Tooly" },
      { id: "off", name: "t3code", enabled: false },
    ];
    expect(detectT3McpServers(servers, (id) => id === "tooly" ? ["t3_thread_launch"] : undefined).map((s) => s.id))
      .toEqual(["t3code_jalebi", "remote", "other", "tooly"]);
  });

  test("prompt names the registered T3 MCP server and says not to poll", async () => {
    t = await startDaemon();
    const { core, t3Code } = t.daemon;
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const thread = core.createThread({ roleId: role.id });
    expect(t3Code.promptSection(role, thread)).toBeUndefined();
    // Enabling with no T3 MCP server registered still emits nothing: T3 Code is MCP-only.
    t3Code.setConfig({ enabled: true });
    expect(t3Code.promptSection(role, thread)).toBeUndefined();
    await t.rpc("mcp.servers.register", { id: "t3code_jalebi", name: "T3 Code", transport: "http", url: "https://t3.test/mcp" });
    const prompt = t3Code.promptSection(role, thread)!;
    expect(prompt).toContain("## T3 Code delegation");
    expect(prompt).toContain("t3code_jalebi (T3 Code)");
    expect(prompt).toContain("t3_thread_launch");
    expect(prompt).toContain("do not poll t3_thread_wait");
    expect(prompt).toContain("do NOT call pull_request_read");
    expect(prompt).toContain("helm_task_update");
    expect(prompt).not.toContain("helm_t3_");

    // A role that may not call the server does not get steered to it.
    expect(t3Code.promptSection({ ...role, allowedMcpServers: ["crm"] }, thread)).toBeUndefined();
  });

  test("mcp_call on t3_thread_launch auto-registers a watch that wakes the calling thread", async () => {
    t = await startDaemon();
    const { core, tools, t3McpWatcher, mcpClients } = t.daemon;
    await t.rpc("mcp.servers.register", { id: "t3code_jalebi", name: "T3 Code", transport: "http", url: "https://t3.test/mcp" });
    let release = false;
    const calls: { tool: string; args: Record<string, unknown> }[] = [];
    (mcpClients as unknown as { callTool: (s: string, tool: string, args: Record<string, unknown>) => Promise<McpCallResult> }).callTool = async (_s, tool, args) => {
      calls.push({ tool, args });
      if (tool === "t3_thread_launch") return text({ threadId: "t3-thr", runId: "run-9", link: "https://t3.test/t/9", status: "running" });
      if (tool === "t3_project_list") return text({ projects: [] });
      if (tool === "t3_thread_wait") {
        await new Promise((r) => setTimeout(r, 5));
        return text(release ? { status: "completed" } : { status: "running", timedOut: true });
      }
      return READ;
    };
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const thread = core.createThread({ roleId: role.id, kind: "side_chat", title: "Delegate" });
    const ctx: ToolContext = { requester: { type: "agent", id: role.id, name: "Helm" }, roleId: role.id, threadId: thread.id };

    const listed = await tools.invoke("mcp_call", { server: "t3code_jalebi", tool: "t3_project_list", arguments: {} }, ctx);
    expect(listed.status).toBe("ok");
    expect((listed as { output: Record<string, unknown> }).output.helmAutoWatch).toBeUndefined();

    const launched = await tools.invoke("mcp_call", { server: "t3code_jalebi", tool: "t3_thread_launch", arguments: { prompt: "merge" } }, ctx);
    expect(launched).toMatchObject({ status: "ok", output: { result: { threadId: "t3-thr" }, helmAutoWatch: { watching: true } } });
    const watch = t3McpWatcher.list()[0]!;
    expect(watch).toMatchObject({ serverName: "t3code_jalebi", t3ThreadId: "t3-thr", t3RunId: "run-9", link: "https://t3.test/t/9", helmThreadId: thread.id, status: "watching" });

    await until(() => calls.filter((c) => c.tool === "t3_thread_wait").length >= 2);
    release = true;
    await until(() => t3McpWatcher.get(watch.id)!.status === "completed");
    await until(() => core.threads.listMessages(thread.id, { limit: 200 }).items.some((m) => m.authorId === "t3-mcp-watcher"));
    const posted = core.threads.listMessages(thread.id, { limit: 200 }).items.filter((m) => m.authorId === "t3-mcp-watcher");
    expect(posted).toHaveLength(1);
    expect(posted[0]!.content).toContain("Merged PR #42");
  });

  test("auto-links T3 thread pullRequests onto the linked Helm task and helm_task_update supports patch.pr", async () => {
    expect(t3ThreadPullRequest({
      thread: {
        pullRequests: [
          { repository: "acme/web", number: 10, url: "https://github.com/acme/web/pull/10", state: "closed" },
          { repository: "acme/web", number: 42, url: "https://github.com/acme/web/pull/42", state: "open" },
        ],
      },
    })).toEqual({ repo: "acme/web", number: 42, url: "https://github.com/acme/web/pull/42" });

    t = await startDaemon();
    const { core, tools, t3McpWatcher, mcpClients } = t.daemon;
    await t.rpc("mcp.servers.register", { id: "t3code_jalebi", name: "T3 Code", transport: "http", url: "https://t3.test/mcp" });
    (mcpClients as unknown as { callTool: (s: string, tool: string, args: Record<string, unknown>) => Promise<McpCallResult> }).callTool = async (_s, tool) => {
      if (tool === "t3_thread_launch") return text({ threadId: "t3-pr", runId: "run-1", link: "https://t3.test/t/pr", status: "running" });
      if (tool === "t3_thread_wait") return text({ status: "completed" });
      return text({
        thread: {
          status: "completed",
          activeRunId: null,
          pullRequests: [{ repository: "noscrubs-dev/noscrubs", number: 5224, url: "https://github.com/noscrubs-dev/noscrubs/pull/5224", state: "open" }],
        },
        items: [{ type: "assistant_message", text: "Opened PR #5224." }],
      });
    };
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const task = core.createTask({ title: "Ship Time Sensitive folder" });
    const thread = core.threads.ensureTaskThread(task.id);
    const ctx: ToolContext = { requester: { type: "agent", id: role.id, name: "Helm" }, roleId: role.id, threadId: thread.id };

    const launched = await tools.invoke("mcp_call", { server: "t3code_jalebi", tool: "t3_thread_launch", arguments: { prompt: "build" } }, ctx);
    expect(launched.status).toBe("ok");
    const watch = t3McpWatcher.list()[0]!;
    await until(() => t3McpWatcher.get(watch.id)!.status === "completed");
    await until(() => Boolean(core.tasks.get(task.id)?.pr));
    expect(core.tasks.get(task.id)?.pr).toMatchObject({
      repo: "noscrubs-dev/noscrubs",
      number: 5224,
      url: "https://github.com/noscrubs-dev/noscrubs/pull/5224",
      ciStatus: "none",
    });

    // Agents can also update or attach PR metadata directly via helm_task_update without clobbering url.
    const updated = await tools.invoke("helm_task_update", {
      task: task.id,
      patch: { pr: { repo: "noscrubs-dev/noscrubs", number: 5224, headSha: "abcdef1234", ciStatus: "passed" } },
    }, ctx);
    expect(updated.status).toBe("ok");
    expect(core.tasks.get(task.id)?.pr).toMatchObject({
      repo: "noscrubs-dev/noscrubs",
      number: 5224,
      url: "https://github.com/noscrubs-dev/noscrubs/pull/5224",
      headSha: "abcdef1234",
      ciStatus: "passed",
    });

    // Passing pr: null unlinks it cleanly.
    const unlinked = await tools.invoke("helm_task_update", { task: task.id, patch: { pr: null } }, ctx);
    expect(unlinked.status).toBe("ok");
    expect(core.tasks.get(task.id)?.pr).toBeUndefined();
  });
});
