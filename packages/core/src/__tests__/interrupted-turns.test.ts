import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helmAgentTemplate, RUN_INTERRUPTED_SUMMARY, type RunId, type ThreadId } from "@helm/protocol";
import { HelmCore, MIGRATIONS } from "../index";
import { testClock } from "./helpers";

function setup() {
  const t = testClock("2026-12-30T10:00:00.000Z");
  const core = new HelmCore({ clock: t.clock });
  const role = core.upsertRole({ role: helmAgentTemplate() }).role;
  const say = (threadId: string, content: string) => core.sendToThread(threadId, { authorType: "owner", authorId: "owner", content, wake: false }).message;
  const run = (threadId: string, status: "running" | "queued" = "queued") => core.startRun({ agentId: role.id, threadId: threadId as ThreadId, status }).id;
  const answer = (threadId: string, runId: string, content: string) => core.replyToThread(threadId, { authorType: "agent", authorId: role.id, runId, content });
  const texts = (threadId: string) => core.threads.transcript(threadId).map((m) => m.content);
  return { ...t, core, say, run, answer, texts };
}

describe("where a reply stands in the chat", () => {
  for (const kind of ["side_chat", "task_thread"] as const) {
    test(`${kind}: the partial reply of an interrupted turn stands before the message that interrupted it`, () => {
      const { core, advance, say, run, answer, texts } = setup();
      const thread = core.createThread({ kind, ...(kind === "task_thread" && { taskId: core.createTask({ title: "Set up search" }).id }) }).id;
      say(thread, "set up search");
      const first = run(thread, "running");
      advance(60_000);
      say(thread, "how big is it?");
      core.updateRunStatus(first, "cancelled", { summary: RUN_INTERRUPTED_SUMMARY });
      const second = run(thread);
      advance(70);
      const partial = answer(thread, first, "Downloading.");
      expect(partial.createdAt).toBe("2026-12-30T10:00:59.999Z");
      advance(5_000);
      answer(thread, second, "12 GB.");
      expect(texts(thread)).toEqual(["set up search", "Downloading.", "how big is it?", "12 GB."]);
      // Newest first is the same order, and the chat is as recent as its last change.
      expect(core.threads.listMessages(thread, { limit: 2 }).items.map((m) => m.content)).toEqual(["12 GB.", "how big is it?"]);
      expect(core.threads.require(thread).updatedAt).toBe("2026-12-30T10:01:05.070Z");
      core.close();
    });
  }

  test("replies and messages that wait for their own run alternate", () => {
    const { core, advance, say, run, answer, texts } = setup();
    const thread = core.createThread({ title: "Chat" }).id;
    const runs: RunId[] = [];
    for (const [i, text] of ["one", "two", "three"].entries()) {
      say(thread, text);
      runs.push(run(thread, i ? "queued" : "running"));
      advance(1_000);
    }
    for (const [i, id] of runs.entries()) {
      answer(thread, id, `answer ${i + 1}`);
      advance(1_000);
    }
    expect(texts(thread)).toEqual(["one", "answer 1", "two", "answer 2", "three", "answer 3"]);
    core.close();
  });

  test("a message the run took in itself is answered below it", () => {
    const { core, advance, say, run, answer, texts } = setup();
    const thread = core.createThread({ title: "Chat" }).id;
    say(thread, "one");
    const only = run(thread, "running");
    advance(1_000);
    say(thread, "also this");
    advance(1_000);
    answer(thread, only, "both done");
    expect(texts(thread)).toEqual(["one", "also this", "both done"]);
    core.close();
  });

  test("a reply that takes an earlier place is still new to what reads the chat as it grows", () => {
    const { core, advance, say, run, answer } = setup();
    const thread = core.createThread({ title: "Chat" }).id;
    say(thread, "one");
    const first = run(thread, "running");
    advance(1_000);
    const waiting = say(thread, "two");
    run(thread);
    advance(1_000);
    answer(thread, first, "answer 1");
    expect(core.threads.transcriptAfter(thread, waiting.id, 10).map((m) => m.content)).toEqual(["answer 1"]);
    core.close();
  });
});

test("v19 puts stored replies of interrupted turns in their place and tells stopped calls from failed ones", () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-m019-"));
  try {
    const path = join(dir, "helm.db");
    const raw = new Database(path);
    for (const m of MIGRATIONS.filter((x) => x.version <= 18)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 18");
    const at = (s: string) => `2026-12-30T10:${s}Z`;
    raw.run("INSERT INTO threads (id, role_id, title, kind, status, created_at, updated_at) VALUES ('thr_A', 'agt_x', 'Chat', 'side_chat', 'active', ?, ?)", [at("00:00.000"), at("00:00.000")]);
    const run = (id: string, status: string, created: string, finished: string | null) => raw.run(
      "INSERT INTO agent_runs (id, agent_id, thread_id, pod_id, status, model, created_at, finished_at) VALUES (?, 'agt_x', 'thr_A', 'pod_x', ?, 'm', ?, ?)", [id, status, created, finished]);
    const message = (id: string, author: string, created: string, runId: string | null = null, calls: unknown[] = []) => raw.run(
      "INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, run_id, tool_calls_json, created_at) VALUES (?, 'thr_A', ?, 'x', 'x', ?, ?, ?, ?)",
      [id, author, id, runId, JSON.stringify(calls), created]);
    const call = (id: string, over: object) => ({ id, tool: "acp.execute", input: { title: "echo \"hi\" é" }, startedAt: at("00:30.000"), finishedAt: at("10:00.060"), ...over });
    run("run_1", "cancelled", at("00:00.010"), at("10:00.010"));
    run("run_2", "completed", at("10:00.012"), at("10:09.000"));
    message("msg_1", "owner", at("00:00.000"));
    message("msg_note", "agent", at("05:00.000"), "run_1");
    message("msg_2", "owner", at("10:00.000"));
    message("msg_partial", "agent", at("10:00.070"), "run_1", [
      call("ok", { status: "succeeded", output: { exit_code: 0 } }),
      call("killed", { status: "failed" }),
      call("marked", { status: "failed", error: "Cancelled: the run was stopped before this call finished." }),
      call("failed", { status: "failed", error: "no such file", finishedAt: at("04:00.000") }),
    ]);
    message("msg_answer", "agent", at("10:08.000"), "run_2", [call("late", { status: "failed", finishedAt: at("11:00.000") })]);
    raw.close();

    const core = new HelmCore({ path });
    const all = core.threads.transcript("thr_A");
    expect(all.map((m) => m.id as string)).toEqual(["msg_1", "msg_note", "msg_partial", "msg_2", "msg_answer"]);
    expect(all[1]!.createdAt).toBe(at("05:00.000"));
    expect(all[2]!.createdAt).toBe(at("09:59.999"));
    expect(all[2]!.toolCalls.map((c) => [c.id, c.status, c.error])).toEqual([
      ["ok", "succeeded", undefined], ["killed", "stopped", undefined], ["marked", "stopped", undefined], ["failed", "failed", "no such file"],
    ]);
    expect(all[2]!.toolCalls[1]!.input).toEqual({ title: "echo \"hi\" é" });
    expect(all[4]!.createdAt).toBe(at("10:08.000"));
    expect(all[4]!.toolCalls[0]!.status).toBe("failed");
    core.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
