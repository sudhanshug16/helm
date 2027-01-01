import { afterAll, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, type HelmStreamEvent, type Thread } from "@helm/protocol";
import { cleanGeneratedTitle, shouldAutoTitle } from "../agents/chat-titler";
import { InternalCompleteError } from "../agents/internal-model";
import type { CompleteInput } from "../agents/runtime";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

afterAll(cleanupDirs);

const thread = (patch: Partial<Thread>): Thread => ({
  id: "thr_00000000000000000000000001",
  roleId: DEFAULT_MAIN_AGENT_ID,
  kind: "side_chat",
  title: "",
  status: "active",
  unreadCount: 0,
  createdAt: "2026-12-17T00:00:00.000Z",
  updatedAt: "2026-12-17T00:00:00.000Z",
  ...patch,
}) as Thread;

const POINTED = "Why is prod deploy not getting queued?\n\n<helm_point_context>\nPointed at: Woodpecker pipeline list\n</helm_point_context>";

describe("shouldAutoTitle", () => {
  test("placeholder titles of plain side chats", () => {
    for (const title of ["", "New chat", "new chat", "Main", "Ask · pecker.skate-liberty.ts.net", "Point & Ask · Slack", "ask · Admin"]) {
      expect(shouldAutoTitle(thread({ title }), POINTED)).toBe(true);
    }
  });

  test("draft titles cut from the first message, with or without an ellipsis", () => {
    const long = "Investigate why the nightly backup job on jalebi keeps failing with a permissions error since Monday";
    expect(shouldAutoTitle(thread({ title: "Fix the login bug" }), "\n  Fix the   login bug  \nmore detail")).toBe(true);
    expect(shouldAutoTitle(thread({ title: "Investigate why the nightly backup job on jalebi keeps…" }), long)).toBe(true);
    expect(shouldAutoTitle(thread({ title: "Why is prod deploy not getting queued?" }), POINTED)).toBe(true);
  });

  test("deliberate titles and non-chat threads are left alone", () => {
    const msg = "Investigate login bug for the payroll app";
    for (const title of ["Payroll", "Branch · Deploy fix", "Investigate login bug (branch)", "My saved chat", "Investigate"]) {
      expect(shouldAutoTitle(thread({ title }), msg)).toBe(false);
    }
    expect(shouldAutoTitle(thread({ title: "Ask · Slack", kind: "task_thread" }), msg)).toBe(false);
    expect(shouldAutoTitle(thread({ title: "Main", kind: "role_main" }), msg)).toBe(false);
    expect(shouldAutoTitle(thread({ title: "Ask · Slack", taskId: "tsk_00000000000000000000000001" as Thread["taskId"] }), msg)).toBe(false);
    expect(shouldAutoTitle(thread({ title: "", handoff: { skill: "browser" } as unknown as Thread["handoff"] }), msg)).toBe(false);
    expect(shouldAutoTitle(thread({ title: "" }), "<helm_point_context>only context</helm_point_context>")).toBe(false);
    expect(shouldAutoTitle(thread({ title: "" }), "<helm_citations>\n[{\"text\":\"quoted\"}]\n</helm_citations>")).toBe(false);
    expect(shouldAutoTitle(thread({ title: "New chat" }), "Fix retry loop\n\n<helm_citations>\n[{\"text\":\"quoted\"}]\n</helm_citations>")).toBe(true);
  });
});

describe("cleanGeneratedTitle", () => {
  test("strips quotes, markdown, prefixes and trailing periods", () => {
    expect(cleanGeneratedTitle('"Prod deploy not queued on Woodpecker."')).toBe("Prod deploy not queued on Woodpecker");
    expect(cleanGeneratedTitle("# Title: Payroll export fails")).toBe("Payroll export fails");
    expect(cleanGeneratedTitle("- **Nightly backup failing**")).toBe("Nightly backup failing");
    expect(cleanGeneratedTitle("“Slack reminder setup”")).toBe("Slack reminder setup");
    expect(cleanGeneratedTitle("\n  Fix   login\tbug \nsecond line")).toBe("Fix login bug");
  });

  test("caps long titles on a word boundary", () => {
    const out = cleanGeneratedTitle("Investigate why the nightly backup job on jalebi keeps failing with a permissions error since Monday")!;
    expect(out.length).toBeLessThanOrEqual(72);
    expect("Investigate why the nightly backup job on jalebi keeps failing with a permissions error".startsWith(out)).toBe(true);
    expect(out.endsWith(" ")).toBe(false);
    expect(cleanGeneratedTitle("x".repeat(100))).toBe("x".repeat(72));
  });

  test("rejects empty and placeholder junk", () => {
    for (const raw of ["", "   ", '""', "Untitled", "New chat", "Title:", "...", "Ask · Slack"]) {
      expect(cleanGeneratedTitle(raw)).toBeUndefined();
    }
  });
});

describe("ChatTitler in the daemon", () => {
  type Stub = (input: CompleteInput) => Promise<{ text: string; json?: unknown }>;
  const stubComplete = (t: TestDaemon, fn: Stub) => {
    const calls: CompleteInput[] = [];
    (t.daemon.runtime as unknown as { complete: Stub }).complete = (input) => (calls.push(input), fn(input));
    return calls;
  };
  const replyWith = (title: string): Stub => async () => ({ text: JSON.stringify({ title }), json: { title } });
  const create = async (t: TestDaemon, title: string): Promise<Thread> =>
    (await t.rpc("threads.create", { roleId: DEFAULT_MAIN_AGENT_ID, title, kind: "side_chat" })).thread;
  const titleOf = (t: TestDaemon, id: string) => t.daemon.core.getThread(id)?.title;

  test("first owner message in an Ask chat is summarized through AgentRuntime.complete and emitted", async () => {
    const t = await startDaemon();
    try {
      const events: HelmStreamEvent[] = [];
      t.daemon.core.subscribe((e) => events.push(e));
      const th = await create(t, "Ask · pecker.skate-liberty.ts.net");
      await t.rpc("threads.send", { threadId: th.id, content: POINTED });
      await t.daemon.chatTitler.waitForIdle();
      // Real runtime path (mock internal LLM): one `chat_title` request without the screen context.
      expect(t.internal.titleCalls).toHaveLength(1);
      const prompt = t.internal.titleCalls[0]!.messages.flatMap((m) => m.content.map((b) => (b.type === "text" ? b.text : ""))).join("\n");
      expect(prompt).toContain("Why is prod deploy not getting queued?");
      expect(prompt).toContain("pecker.skate-liberty.ts.net");
      expect(prompt).not.toContain("Pointed at");
      expect(titleOf(t, th.id)).toBe("Test chat title");
      expect(events.some((e) => e.type === "thread.updated" && e.thread.id === th.id && e.thread.title === "Test chat title")).toBe(true);
      const internal = t.daemon.core.listThreads({ kind: "system_internal" }).items.find((x) => x.title === "internal:chat_title");
      expect(internal).toBeDefined();

      // A follow-up never re-titles.
      const calls = stubComplete(t, replyWith("Something else entirely"));
      await t.rpc("threads.send", { threadId: th.id, content: "And what about staging?" });
      await t.daemon.chatTitler.waitForIdle();
      expect(calls).toHaveLength(0);
      expect(titleOf(t, th.id)).toBe("Test chat title");
    } finally { await t.stop(); }
  });

  test("the model is told what the owner pointed at, and that the app around it is not the topic", async () => {
    const t = await startDaemon();
    try {
      const th = await create(t, "Ask · Lighthouse");
      await t.rpc("threads.send", { threadId: th.id, content: [
        "can you help set this up on the old laptop", "", "<helm_point_context>",
        'Pointed at: Lighthouse · "Which links are in the description?"',
        'Source: Lighthouse (com.example.lighthouse) · window "I built my own photo server - VideoTube"',
        "Element: group", "Bounds: x=10 y=20 300×200 (screen points)", "Screenshot: attached (600×400 PNG)",
        "Context:", "Which links are in the description?", "He shows how to install Photoprism at home.", "</helm_point_context>",
      ].join("\n") });
      await t.daemon.chatTitler.waitForIdle();
      const { system, messages } = t.internal.titleCalls[0]!;
      const prompt = messages.flatMap((m) => m.content.map((b) => (b.type === "text" ? b.text : ""))).join("\n");
      expect(prompt).toBe([
        "Owner's first message:", "<message>", "can you help set this up on the old laptop", "</message>", "",
        "What the owner was pointing at:", "<pointed_at>", "I built my own photo server - VideoTube", "Which links are in the description?",
        "He shows how to install Photoprism at home.", "</pointed_at>", "", "App it was shown in: Lighthouse",
      ].join("\n"));
      expect(system).toContain("The owner's own words decide the topic.");
      expect(system).toContain("Never make it the topic unless their words are about that app itself.");
    } finally { await t.stop(); }
  });

  test("draft chats are summarized; custom titles and wake:false sends are not", async () => {
    const t = await startDaemon();
    try {
      const calls = stubComplete(t, replyWith('"Prod deploy not queued on Woodpecker."'));
      const draft = await create(t, "Why is prod deploy not getting queued?");
      await t.rpc("threads.send", { threadId: draft.id, content: POINTED });
      const custom = await create(t, "My saved chat");
      await t.rpc("threads.send", { threadId: custom.id, content: "Find the latest invoice" });
      const quiet = await create(t, "Ask · Admin");
      await t.rpc("threads.send", { threadId: quiet.id, content: "Find the latest invoice", wake: false });
      await t.daemon.chatTitler.waitForIdle();
      expect(calls.map((c) => c.purpose)).toEqual(["chat_title"]);
      expect(calls[0]!.schema).toBeDefined();
      expect(calls[0]!.timeoutMs).toBe(15_000);
      expect(titleOf(t, draft.id)).toBe("Prod deploy not queued on Woodpecker");
      expect(titleOf(t, custom.id)).toBe("My saved chat");
      expect(titleOf(t, quiet.id)).toBe("Ask · Admin");
    } finally { await t.stop(); }
  });

  test("a failing completion leaves the placeholder title", async () => {
    const t = await startDaemon();
    try {
      const calls = stubComplete(t, async () => { throw new InternalCompleteError("unavailable", "no backend"); });
      const th = await create(t, "");
      const sent = await t.rpc("threads.send", { threadId: th.id, content: "Book a table for two tonight" });
      expect(sent.message.content).toBe("Book a table for two tonight");
      await t.daemon.chatTitler.waitForIdle();
      expect(calls).toHaveLength(1);
      expect(titleOf(t, th.id)).toBe("");
    } finally { await t.stop(); }
  });

  test("a rename while the model is thinking is never clobbered", async () => {
    const t = await startDaemon();
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      stubComplete(t, async () => (await gate, { text: '{"title":"Late model title"}', json: { title: "Late model title" } }));
      const th = await create(t, "Point & Ask · Slack");
      await t.rpc("threads.send", { threadId: th.id, content: "Summarize this channel" });
      t.daemon.core.retitleThread(th.id, "Renamed by owner");
      release();
      await t.daemon.chatTitler.waitForIdle();
      expect(titleOf(t, th.id)).toBe("Renamed by owner");
    } finally { await t.stop(); }
  });

  test("linking a thread to a task while ChatTitler is in flight keeps the task title", async () => {
    const t = await startDaemon();
    try {
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      stubComplete(t, async () => (await gate, { text: '{"title":"Build the proposed project"}', json: { title: "Build the proposed project" } }));
      const th = await create(t, "Point & Ask · Slack");
      await t.rpc("threads.send", { threadId: th.id, content: "let's build this" });
      const task = t.daemon.core.createTask({ title: "ActiveAdmin pickup slot red highlight" }, { actor: "owner" });
      t.daemon.core.linkThreadToTask(th.id, task.id);
      expect(titleOf(t, th.id)).toBe(`${task.key}: ActiveAdmin pickup slot red highlight`);
      release();
      await t.daemon.chatTitler.waitForIdle();
      expect(titleOf(t, th.id)).toBe(`${task.key}: ActiveAdmin pickup slot red highlight`);
    } finally { await t.stop(); }
  });

  test("daemon stop aborts an in-flight title request", async () => {
    const t = await startDaemon();
    let signal: AbortSignal | undefined;
    stubComplete(t, (input) => {
      signal = input.signal;
      return new Promise((_, reject) => input.signal?.addEventListener("abort", () => reject(new InternalCompleteError("cancelled", "stopped"))));
    });
    const th = await create(t, "");
    await t.rpc("threads.send", { threadId: th.id, content: "Plan the offsite agenda" });
    await t.stop();
    expect(signal?.aborted).toBe(true);
    await t.daemon.chatTitler.waitForIdle();
  });
});
