import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import type { ToolContext } from "../agents/tool-registry";
import { detectT3McpServers } from "../integrations/t3-code";
import type { HelmStreamEvent, T3CodeWatch } from "@helm/protocol";
import {
  T3McpWatcher, t3HasSettledRun, t3LatestReply, t3ObservedOutcome, t3RunOutcome, t3ThreadMetadata, t3ThreadPullRequest, t3ThreadStillActive,
} from "../integrations/t3-mcp-watcher";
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
    const events: HelmStreamEvent[] = [];
    const make = () => {
      const watcher = new T3McpWatcher({
        core, mcp, waitTimeoutMs: 5, backoffMs: 1, maxBackoffMs: 2, pollDelayMs: 0, publish: (e) => events.push(e), ...opts,
      });
      watchers.push(watcher);
      return watcher;
    };
    const watchEvents = () => events.filter((e): e is Extract<HelmStreamEvent, { type: "t3.watch.updated" }> => e.type === "t3.watch.updated").map((e) => e.watch);
    return { core, thread, mcp, make, events, watchEvents };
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

  test("publishes t3.watch.updated on start, on live workState / title changes (deduped), and on completion", async () => {
    let waits = 0;
    const { core, thread, make, watchEvents } = setup(({ tool }) => {
      if (tool === "t3_thread_wait") {
        waits++;
        if (waits <= 2) return text({ status: "running", timedOut: true });
        if (waits <= 4) return text({ status: "running", timedOut: true, thread: { title: "Fix login", workState: "waiting_for_children" } });
        return text({ status: "completed" });
      }
      return text({ thread: { status: "idle", title: "Fix login", link: "https://t3.test/t/fix", recentRuns: [{ id: "run-1", status: "completed" }] }, messages: [{ role: "assistant", text: "done" }] });
    });
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", t3RunId: "run-1", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    const seen = watchEvents();
    // start → title + link looked up once → waiting_for_children (once, despite two identical polls) → completed.
    expect(seen.map((w) => [w.status, w.t3Status, w.title ?? null])).toEqual([
      ["watching", "running", null],
      ["watching", "running", "Fix login"],
      ["watching", "waiting_for_children", "Fix login"],
      ["completed", "completed", "Fix login"],
    ]);
    expect(seen.every((w) => w.id === watch.id && w.helmThreadId === thread.id && w.taskId === undefined)).toBe(true);
    expect(seen.at(-1)!.link).toBe("https://t3.test/t/fix");
    expect(watcher.get(watch.id)).toMatchObject({ status: "completed", t3Status: "completed", title: "Fix login", link: "https://t3.test/t/fix" });
    expect(systemMessages(core, thread.id)).toHaveLength(1);
  });

  test("finish publishes waiting_input and failed terminal statuses with the task id resolved", async () => {
    const { core, make, watchEvents } = setup(({ tool, args }) => {
      if (tool === "t3_thread_wait") return text(args.threadId === "t3-input" ? { status: "running", pendingQuestion: { text: "Which branch?" } } : { run: { status: "failed" } });
      return READ;
    });
    const task = core.createTask({ title: "Ship T3 status" });
    const taskThread = core.threads.ensureTaskThread(task.id);
    const watcher = make();
    watcher.start();
    const a = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-input", helmThreadId: taskThread.id }).watch;
    const b = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-fail", helmThreadId: taskThread.id }).watch;
    await watcher.settled(a.id);
    await watcher.settled(b.id);
    const last = (id: string) => watchEvents().filter((w) => w.id === id).at(-1)!;
    expect(last(a.id)).toMatchObject({ status: "completed", t3Status: "waiting_input", taskId: task.id });
    expect(last(b.id)).toMatchObject({ status: "failed", t3Status: "failed", taskId: task.id });
  });

  test("a follow-up run discovered on t3_thread_read is persisted and published", async () => {
    let reads = 0;
    const { thread, make, watchEvents } = setup(({ tool }) => {
      if (tool === "t3_thread_wait") return text({ status: "completed" });
      return ++reads === 1
        ? text({ thread: { activeRunId: "run-2", status: "running", workState: "working", recentRuns: [{ id: "run-2", status: "running" }] } })
        : text({ thread: { status: "idle", recentRuns: [{ id: "run-2", status: "completed" }] }, messages: [{ role: "assistant", text: "ok" }] });
    });
    const watcher = make();
    watcher.start();
    const { watch } = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-thr", t3RunId: "run-1", helmThreadId: thread.id });
    await watcher.settled(watch.id);
    const seen = watchEvents();
    expect(seen.some((w) => w.status === "watching" && w.t3RunId === "run-2" && w.t3Status === "working")).toBe(true);
    expect(seen.at(-1)).toMatchObject({ status: "completed", t3RunId: "run-2" });
  });

  test("listProtocol keeps the latest row per (Helm thread, T3 thread), active first, filtered by thread / task / activeOnly", async () => {
    let now = Date.parse("2026-12-22T10:00:00.000Z");
    const core = new HelmCore({ seedDefaults: true });
    cores.push(core);
    const roleId = core.getDefaultRoleId()!;
    const chat = core.createThread({ roleId, kind: "side_chat", title: "Chat" });
    const task = core.createTask({ title: "Task" });
    const taskThread = core.threads.ensureTaskThread(task.id);
    const watcher = new T3McpWatcher({ core, mcp: fakeMcp(() => text({})), now: () => (now += 1000) });
    watchers.push(watcher);
    // Not started: rows stay put, no loops.
    watcher.recordObserved({ serverName: "t3code", t3ThreadId: "t3-a", helmThreadId: chat.id, status: "completed", t3Status: "completed" });
    const active = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-a", t3RunId: "run-2", helmThreadId: chat.id }).watch;
    watcher.recordObserved({ serverName: "t3code", t3ThreadId: "t3-b", helmThreadId: chat.id, status: "failed", t3Status: "failed", title: "Broken" });
    watcher.recordObserved({ serverName: "t3code", t3ThreadId: "t3-c", helmThreadId: taskThread.id, status: "completed", t3Status: "waiting_input" });
    watcher.recordObserved({ serverName: "t3code", t3ThreadId: "t3-a", helmThreadId: taskThread.id, status: "completed", t3Status: "completed" });

    const all = watcher.listProtocol();
    expect(all.map((w) => [w.helmThreadId === chat.id ? "chat" : "task", w.t3ThreadId, w.status])).toEqual([
      ["chat", "t3-a", "watching"],
      ["task", "t3-a", "completed"],
      ["task", "t3-c", "completed"],
      ["chat", "t3-b", "failed"],
    ]);
    expect(all[0]!.id).toBe(active.id);
    expect(watcher.listProtocol({ helmThreadId: chat.id }).map((w) => w.t3ThreadId)).toEqual(["t3-a", "t3-b"]);
    expect(watcher.listProtocol({ taskId: task.id }).map((w) => [w.t3ThreadId, w.taskId])).toEqual([["t3-a", task.id], ["t3-c", task.id]]);
    expect(watcher.listProtocol({ activeOnly: true }).map((w) => w.id)).toEqual([active.id]);
    expect(watcher.listProtocol({ limit: 2 })).toHaveLength(2);
  });

  test("recordObserved updates a settled row in place, leaves active watches alone, and only emits on change", () => {
    const { thread, make, watchEvents } = setup(() => text({}));
    const watcher = make();
    const first = watcher.recordObserved({ serverName: "t3code", t3ThreadId: "t3-x", helmThreadId: thread.id, status: "completed", t3Status: "waiting_input", title: "Needs answer" });
    const same = watcher.recordObserved({ serverName: "t3code", t3ThreadId: "t3-x", helmThreadId: thread.id, status: "completed", t3Status: "waiting_input" });
    expect(same.id).toBe(first.id);
    expect(watchEvents()).toHaveLength(1);
    const done = watcher.recordObserved({ serverName: "t3code", t3ThreadId: "t3-x", helmThreadId: thread.id, status: "completed", t3Status: "completed", link: "https://t3.test/t/x" });
    expect(done).toMatchObject({ id: first.id, t3Status: "completed", title: "Needs answer", link: "https://t3.test/t/x" });
    expect(watchEvents()).toHaveLength(2);
    expect(watcher.list()).toHaveLength(1);
    const live = watcher.watch({ serverName: "t3code", t3ThreadId: "t3-y", helmThreadId: thread.id }).watch;
    expect(watcher.recordObserved({ serverName: "t3code", t3ThreadId: "t3-y", helmThreadId: thread.id, status: "completed", t3Status: "completed" }).id).toBe(live.id);
    expect(watcher.get(live.id)!.status).toBe("watching");
  });

  test("a running watch without a title looks it up once, keeping titles learned elsewhere", async () => {
    let waits = 0;
    let named = true;
    const { thread, mcp, make } = setup(({ tool }) => {
      if (tool === "t3_thread_wait") return text({ status: "running", timedOut: true, workState: ++waits % 2 ? "working" : "waiting_for_children" });
      return text({ thread: { status: "running", ...(named && { title: "Generated title", link: "https://t3.test/t/gen" }) } });
    });
    const reads = () => mcp.calls.filter((c) => c.tool === "t3_thread_read").length;
    const watcher = make();
    watcher.start();
    const first = watcher.watch({ serverName: "t3code", t3ThreadId: "mcp:87817a98", helmThreadId: thread.id }).watch;
    await until(() => waits >= 4);
    expect(watcher.get(first.id)).toMatchObject({ status: "watching", title: "Generated title", link: "https://t3.test/t/gen" });
    expect(reads()).toBe(1);

    // T3 has no title yet: still a single lookup, and a title stored from outside the loop survives its updates.
    named = false;
    const second = watcher.watch({ serverName: "t3code", t3ThreadId: "mcp:other", helmThreadId: thread.id }).watch;
    await until(() => reads() === 2);
    watcher.updateMetadata(watcher.get(second.id)!, { title: "Named by a read" });
    const seen = waits;
    await until(() => waits >= seen + 6);
    expect(reads()).toBe(2);
    expect(watcher.get(second.id)!.title).toBe("Named by a read");

    // Launched with a title: nothing to look up.
    watcher.watch({ serverName: "t3code", t3ThreadId: "mcp:titled", title: "Given", helmThreadId: thread.id });
    const later = waits;
    await until(() => waits >= later + 6);
    expect(reads()).toBe(2);
  });

  test("start() drops rows that were only ever read, and keeps every real watch", async () => {
    let now = Date.parse("2026-12-22T10:00:00.000Z");
    const core = new HelmCore({ seedDefaults: true });
    cores.push(core);
    const thread = core.createThread({ roleId: core.getDefaultRoleId()!, kind: "side_chat", title: "T-513" });
    const mcp = fakeMcp(({ tool }) => tool === "t3_thread_wait" ? text({ status: "completed" }) : READ);
    const make = () => {
      const watcher = new T3McpWatcher({ core, mcp, waitTimeoutMs: 5, pollDelayMs: 0, now: () => (now += 1000) });
      watchers.push(watcher);
      return watcher;
    };
    make().start(); // empty table
    const old = make();
    const done = old.watch({ serverName: "t3code", t3ThreadId: "t3-launched", helmThreadId: thread.id }).watch;
    const running = old.watch({ serverName: "t3code", t3ThreadId: "t3-running", helmThreadId: thread.id }).watch;
    // A real watch that settled before its first poll was counted still has its two-hour expiry.
    core.db.run("UPDATE t3_mcp_watches SET status = 'completed' WHERE id = ?", done.id);
    for (const [id, status] of [["t3-520", "completed"], ["t3-ci", "failed"]] as const) {
      old.recordObserved({ serverName: "t3code", t3ThreadId: id, helmThreadId: thread.id, status, t3Status: status });
    }
    expect(old.list()).toHaveLength(4);

    const watcher = make();
    watcher.start();
    expect(watcher.list().map((w) => w.id).sort()).toEqual([done.id, running.id].sort());
    await watcher.settled(running.id);
    expect(watcher.pruneReadOnlyObserved()).toBe(0);
    expect(watcher.list()).toHaveLength(2);
  });

  test("payload helpers", () => {
    expect(t3ThreadMetadata({ status: "running", thread: { title: "Fix", link: "https://t3/x", workState: "waiting_for_children" } }))
      .toEqual({ title: "Fix", link: "https://t3/x", t3Status: "waiting_for_children" });
    expect(t3ThreadMetadata({ status: "running", pendingQuestion: { text: "?" } })).toEqual({ t3Status: "waiting_input" });
    expect(t3ThreadMetadata({ title: "Top", thread: { status: "idle" } })).toEqual({ title: "Top", t3Status: "idle" });
    expect(t3ThreadMetadata(undefined)).toEqual({});
    expect(t3ObservedOutcome({ thread: { status: "idle", waitingForInput: true } })).toEqual({ watch: "completed", t3Status: "waiting_input" });
    expect(t3ObservedOutcome({ thread: { status: "idle", recentRuns: [{ id: "r", status: "failed" }] } })).toEqual({ watch: "failed", t3Status: "failed" });
    expect(t3ObservedOutcome({ thread: { status: "idle", recentRuns: [{ id: "r", status: "completed" }] } })).toEqual({ watch: "completed", t3Status: "idle" });
    expect(t3ObservedOutcome({ thread: {} })).toEqual({ watch: "completed", t3Status: "idle" });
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
      if (tool === "t3_thread_send") return text({ threadId: "t3-sent", runId: "run-1", status: "running" });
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

    const launched = await tools.invoke("mcp_call", { server: "t3code_jalebi", tool: "t3_thread_launch", arguments: { prompt: "merge", title: "Merge the PR" } }, ctx);
    expect(launched).toMatchObject({ status: "ok", output: { result: { threadId: "t3-thr" }, helmAutoWatch: { watching: true } } });
    const watch = t3McpWatcher.list()[0]!;
    expect(watch).toMatchObject({ serverName: "t3code_jalebi", t3ThreadId: "t3-thr", t3RunId: "run-9", link: "https://t3.test/t/9", title: "Merge the PR", helmThreadId: thread.id, status: "watching" });

    // Sending to a T3 thread links it too.
    await tools.invoke("mcp_call", { server: "t3code_jalebi", tool: "t3_thread_send", arguments: { threadId: "t3-sent", message: "go" } }, ctx);
    const sent = t3McpWatcher.findLatest("t3code_jalebi", "t3-sent", thread.id)!;
    expect(sent.status).toBe("watching");

    await until(() => calls.filter((c) => c.tool === "t3_thread_wait").length >= 2);
    release = true;
    await until(() => [watch, sent].every((w) => t3McpWatcher.get(w.id)!.status === "completed"));
    const updates = () => core.threads.listMessages(thread.id, { limit: 200 }).items.filter((m) => m.authorId === "t3-mcp-watcher");
    await until(() => updates().length >= 2);
    const posted = updates().filter((m) => m.content.includes("https://t3.test/t/9"));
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

  test("a chat that messages another task's T3 thread keeps its own task's PR; the wake note names the thread id", async () => {
    t = await startDaemon();
    const { core, tools, t3McpWatcher, mcpClients } = t.daemon;
    await t.rpc("mcp.servers.register", { id: "t3code", name: "T3 Code", transport: "http", url: "https://t3.test/mcp" });
    (mcpClients as unknown as { callTool: (s: string, tool: string) => Promise<McpCallResult> }).callTool = async (_s, tool) => {
      if (tool === "t3_thread_send") return text({ threadId: "mcp:other", runId: "run-2", link: "https://t3.test/threads/env-1/mcp%3Aother", status: "running" });
      if (tool === "t3_thread_wait") return text({ status: "completed" });
      return text({
        thread: { status: "completed", activeRunId: null, pullRequests: [{ repository: "acme/web", number: 5301, url: "https://github.com/acme/web/pull/5301", state: "open" }] },
        items: [{ type: "assistant_message", text: "Rebased #5301." }],
      });
    };
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const task = core.createTask({ title: "Staff access" });
    const thread = core.threads.ensureTaskThread(task.id);
    const ctx: ToolContext = { requester: { type: "agent", id: role.id, name: "Helm" }, roleId: role.id, threadId: thread.id };
    await tools.invoke("helm_task_update", { task: task.id, patch: { pr: { repo: "acme/web", number: 5307 } } }, ctx);

    await tools.invoke("mcp_call", { server: "t3code", tool: "t3_thread_send", arguments: { threadId: "mcp:other", message: "rebase" } }, ctx);
    const watch = t3McpWatcher.list()[0]!;
    await until(() => t3McpWatcher.get(watch.id)!.status === "completed");
    const note = await until(() => core.threads.transcript(thread.id).find((m) => m.authorId === "t3-mcp-watcher"));
    expect(core.tasks.get(task.id)?.pr?.number).toBe(5307);
    expect(note.content).toContain("threadId for T3 tools: mcp:other");
  });

  test("mcp_call t3_thread_read never links a T3 thread; it only refreshes one this chat already started", async () => {
    t = await startDaemon();
    const { core, tools, t3McpWatcher, mcpClients } = t.daemon;
    await t.rpc("mcp.servers.register", { id: "t3code_jalebi", name: "T3 Code", transport: "http", url: "https://t3.test/mcp" });
    const server = "t3code_jalebi";
    const link = "https://t3.test/t/mine";
    let thread: Record<string, unknown> = {};
    let waitStatus: Record<string, unknown> = { status: "running", timedOut: true };
    (mcpClients as unknown as { callTool: (s: string, tool: string, args: Record<string, unknown>) => Promise<McpCallResult> }).callTool = async (_s, tool, args) => {
      if (tool === "t3_thread_wait") {
        await new Promise((r) => setTimeout(r, 5));
        return text(waitStatus);
      }
      return text({ thread: { id: args.threadId, ...thread }, messages: [{ role: "assistant", text: "mine done" }] });
    };
    const role = core.getRole(core.getDefaultRoleId()!)!;
    const task = core.createTask({ title: "Watch reads" });
    const chat = core.createThread({ roleId: role.id, kind: "side_chat", title: "Reader" });
    const other = core.createThread({ roleId: role.id, kind: "side_chat", title: "Someone else" });
    core.linkThreadToTask(chat.id, task.id);
    const ctx: ToolContext = { requester: { type: "agent", id: role.id, name: "Helm" }, roleId: role.id, threadId: chat.id };
    const read = async (threadId: string) => {
      const result = await tools.invoke("mcp_call", { server, tool: "t3_thread_read", arguments: { threadId } }, ctx);
      expect(result.status).toBe("ok");
      return (result as { output: Record<string, unknown> }).output.helmAutoWatch as Record<string, unknown> | undefined;
    };
    const updates = () => core.threads.listMessages(chat.id, { limit: 200 }).items.filter((m) => m.authorId === "t3-mcp-watcher");

    // Peeking at unrelated threads, running or settled — even one another Helm chat started — links nothing.
    t3McpWatcher.watch({ serverName: server, t3ThreadId: "t3-theirs", title: "Theirs", helmThreadId: other.id });
    thread = { status: "running", title: "Woodpecker CI outage", activeRunId: "run-7", workState: "working" };
    expect(await read("t3-ci")).toBeUndefined();
    expect(await read("t3-theirs")).toBeUndefined();
    thread = { status: "idle", title: "machine_pricing_spec", waitingForInput: true };
    expect(await read("t3-spec")).toBeUndefined();
    expect(t3McpWatcher.list().map((w) => [w.t3ThreadId, w.helmThreadId])).toEqual([["t3-theirs", other.id]]);
    expect(((await t.rpc("integrations.t3_code.watches.list", { taskId: task.id })) as { items: T3CodeWatch[] }).items).toEqual([]);

    // Already watching: the read fills in the title, link and status.
    const { watch } = t3McpWatcher.watch({ serverName: server, t3ThreadId: "t3-mine", t3RunId: "run-1", title: "Draft title", helmThreadId: chat.id });
    thread = { status: "running", title: "Mine", link, activeRunId: "run-1", workState: "working" };
    expect(await read("t3-mine")).toMatchObject({ watching: true, alreadyWatching: true, watchId: watch.id });
    expect(t3McpWatcher.get(watch.id)).toMatchObject({ status: "watching", title: "Mine", link, t3Status: "working" });

    waitStatus = { status: "completed" };
    thread = { status: "idle", title: "Mine", link, recentRuns: [{ id: "run-1", status: "completed" }] };
    await until(() => t3McpWatcher.get(watch.id)!.status === "completed" && updates().length === 1);

    // Settled: the row is updated in place, without waking Helm.
    thread = { status: "idle", title: "Mine, renamed", link, waitingForInput: true };
    expect(await read("t3-mine")).toBeUndefined();
    const listed = await t.rpc("integrations.t3_code.watches.list", { taskId: task.id }) as { items: T3CodeWatch[] };
    expect(listed.items.map((w) => [w.id, w.title, w.status, w.t3Status])).toEqual([[watch.id, "Mine, renamed", "completed", "waiting_input"]]);
    expect(updates()).toHaveLength(1);

    // Back at work (someone answered it in T3): follow it again.
    waitStatus = { status: "running", timedOut: true };
    thread = { status: "running", title: "Mine, renamed", link, activeRunId: "run-2", workState: "working" };
    const again = await read("t3-mine");
    expect(again).toMatchObject({ watching: true });
    expect(again!.alreadyWatching).toBeUndefined();
    expect(t3McpWatcher.findWatching(server, "t3-mine", chat.id)).toMatchObject({ t3RunId: "run-2", title: "Mine, renamed" });
  });
});
