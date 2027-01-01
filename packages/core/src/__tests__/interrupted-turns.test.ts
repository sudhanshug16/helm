import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { helmAgentTemplate, RUN_INTERRUPTED_SUMMARY } from "@helm/protocol";
import { HelmCore, MIGRATIONS } from "../index";
import { testClock } from "./helpers";

describe("a reply that takes its place before a message", () => {
  for (const kind of ["side_chat", "task_thread"] as const) {
    test(`${kind}: stands there in every order, and is still new to what reads the chat as it grows`, () => {
      const t = testClock("2026-12-30T10:00:00.000Z");
      const core = new HelmCore({ clock: t.clock });
      core.upsertRole({ role: helmAgentTemplate() });
      const thread = core.createThread({ kind, ...(kind === "task_thread" && { taskId: core.createTask({ title: "Set up search" }).id }) }).id;
      const say = (content: string) => core.replyToThread(thread, { authorType: "owner", authorId: "owner", content });
      say("set up search");
      t.advance(60_000);
      const next = say("how big is it?");
      t.advance(5_000);
      const reply = core.replyToThread(thread, { authorType: "agent", authorId: "a", content: "Downloading.", before: next.id });
      expect(reply.createdAt).toBe("2026-12-30T10:00:59.999Z");
      expect(core.threads.transcript(thread).map((m) => m.content)).toEqual(["set up search", "Downloading.", "how big is it?"]);
      expect(core.threads.listMessages(thread, { limit: 2 }).items.map((m) => m.content)).toEqual(["how big is it?", "Downloading."]);
      // The chat is as recent as its last change.
      expect(core.threads.require(thread).updatedAt).toBe("2026-12-30T10:01:05.000Z");
      expect(core.threads.transcriptAfter(thread, next.id, 10).map((m) => m.content)).toEqual(["Downloading."]);
      // Two messages written on this pod in the same millisecond still get distinct milliseconds, so a reply fits between them.
      const burst = [say("one"), say("two")];
      expect(burst[1]!.createdAt > burst[0]!.createdAt).toBe(true);
      core.replyToThread(thread, { authorType: "agent", authorId: "a", content: "between", before: burst[1]!.id });
      expect(core.threads.transcript(thread).map((m) => m.content).slice(3)).toEqual(["one", "between", "two"]);
      // Nothing fits between two messages that truly share a millisecond (e.g. from two pods): it comes last, not before both.
      const sameAt = "2026-12-30T10:02:00.000Z";
      const both = [
        core.replyToThread(thread, { authorType: "owner", authorId: "owner", content: "first", createdAt: sameAt }),
        core.replyToThread(thread, { authorType: "owner", authorId: "owner", content: "second", createdAt: sameAt }),
      ];
      core.replyToThread(thread, { authorType: "agent", authorId: "a", content: "late", before: both[1]!.id });
      expect(core.threads.transcript(thread).map((m) => m.content).slice(6)).toEqual(["first", "second", "late"]);
      core.close();
    });
  }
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
      "INSERT INTO agent_runs (id, agent_id, thread_id, pod_id, status, model, summary, created_at, finished_at) VALUES (?, 'agt_x', 'thr_A', 'pod_x', ?, 'm', ?, ?, ?)", [id, status, status === "cancelled" ? RUN_INTERRUPTED_SUMMARY : null, created, finished]);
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
