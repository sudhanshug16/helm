import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import type { ToolContext } from "../agents/tool-registry";
import { detectT3McpServers } from "../integrations/t3-code";
import { T3McpWatcher, t3LatestReply, t3RunOutcome } from "../integrations/t3-mcp-watcher";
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

  test("payload helpers", () => {
    expect(t3RunOutcome({ status: "running", timedOut: true })).toBeUndefined();
    expect(t3RunOutcome({ resultRun: { status: "cancelled" } })).toEqual({ watch: "cancelled", t3Status: "cancelled" });
    expect(t3RunOutcome({ status: "waiting_input" })).toEqual({ watch: "completed", t3Status: "waiting_input" });
    expect(t3LatestReply({ messages: [{ role: "assistant", content: [{ type: "text", text: "hi" }] }] })).toBe("hi");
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

  test("prompt prefers the registered T3 MCP server, even with the local CLI disabled, and says not to poll", async () => {
    t = await startDaemon({ env: { ...process.env, T3CODE_HOME: "/tmp/helm-nonexistent-t3-home" } });
    const { core, t3Code } = t.daemon;
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const thread = core.createThread({ roleId: role.id });
    expect(t3Code.promptSection(role, thread)).toBeUndefined();
    await t.rpc("mcp.servers.register", { id: "t3code_jalebi", name: "T3 Code", transport: "http", url: "https://t3.test/mcp" });
    const mcpOnly = t3Code.promptSection(role, thread)!;
    expect(mcpOnly).toContain("## T3 Code delegation");
    expect(mcpOnly).toContain("prefer the registered T3 Code MCP server (t3code_jalebi)");
    expect(mcpOnly).toContain("t3_thread_launch");
    expect(mcpOnly).toContain("without polling t3_thread_wait");
    expect(mcpOnly).not.toContain("helm_t3_thread_start");

    t3Code.setConfig({ enabled: true });
    const both = t3Code.promptSection(role, thread)!;
    expect(both).toContain("prefer the registered T3 Code MCP server (t3code_jalebi)");
    expect(both).toContain("Secondary fallback only");
    expect(both).not.toContain("Prefer delegating engineering, code, PR, and git work with helm_t3_thread_start");
    expect(both.indexOf("t3code_jalebi")).toBeLessThan(both.indexOf("helm_t3_thread_start"));

    // A role that may not call the server does not get steered to it.
    expect(t3Code.promptSection({ ...role, allowedMcpServers: ["crm"] }, thread)).toContain("Prefer delegating engineering, code, PR, and git work with helm_t3_thread_start");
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
});
