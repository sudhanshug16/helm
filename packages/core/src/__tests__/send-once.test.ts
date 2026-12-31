/** Sending again after a lost reply: one message, one run, whatever happened to the first attempt. */
import { afterEach, describe, expect, test } from "bun:test";
import { helmAgentTemplate, newId, type HelmStreamEvent } from "@helm/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmCore } from "../core";
import { syncPair, testClock } from "./helpers";

const cores: HelmCore[] = [];
const dirs: string[] = [];
const time = testClock();
function open(path?: string) {
  const core = new HelmCore({ clock: time.clock, ...(path && { path }) });
  cores.push(core);
  return core;
}
function pod(path?: string) {
  const core = open(path);
  core.upsertRole({ role: helmAgentTemplate() });
  return core;
}
afterEach(() => {
  for (const core of cores.splice(0)) core.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const owner = { authorType: "owner", authorId: "owner", authorName: "Owner" } as const;
const send = (core: HelmCore, threadId: string, id: string, content = "yes", extra = {}) =>
  core.sendToThread(threadId, { ...owner, id: id as never, content, ...extra });
const chat = (core: HelmCore, title = "Chat") => core.createThread({ title }).id;
const messages = (core: HelmCore, threadId: string) => core.threads.transcript(threadId).map((m) => m.content);
const runs = (core: HelmCore, threadId: string) => core.listRuns({ threadId }).items;

describe("a repeated message id", () => {
  test("returns the first message and run, in every kind of chat, and changes nothing", () => {
    const core = pod();
    const task = core.createTask({ title: "Ship" });
    const threads = [chat(core), core.ensureRoleMainThread(core.getDefaultRoleId()!).id, core.createThread({ kind: "task_thread", taskId: task.id }).id];
    for (const threadId of threads) {
      const id = newId("message");
      const first = send(core, threadId, id);
      expect(first).toMatchObject({ message: { id, threadId }, runId: expect.any(String) });
      time.advance(5_000);
      const events: HelmStreamEvent[] = [];
      const off = core.subscribe((event) => events.push(event));
      const ops = core.oplog.count();
      expect(send(core, threadId, id)).toEqual(first);
      off();
      expect(events).toEqual([]);
      expect(core.oplog.count()).toBe(ops);
      expect(messages(core, threadId)).toEqual(["yes"]);
      expect(runs(core, threadId)).toHaveLength(1);
    }
  });

  test("different ids post the same words twice", () => {
    const core = pod();
    const threadId = chat(core);
    const [a, b] = [send(core, threadId, newId("message")), send(core, threadId, newId("message"))];
    expect(a.message.id).not.toBe(b.message.id);
    expect(messages(core, threadId)).toEqual(["yes", "yes"]);
    expect(runs(core, threadId)).toHaveLength(2);
  });

  test("still works after a restart, after the run ended and after the chat was archived", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-send-once-"));
    dirs.push(dir);
    const before = pod(join(dir, "helm.db"));
    const threadId = chat(before);
    const id = newId("message");
    const first = send(before, threadId, id);
    cores.splice(cores.indexOf(before), 1);
    before.close();

    const after = open(join(dir, "helm.db"));
    time.advance(60_000);
    after.updateRunStatus(first.runId!, "completed");
    expect(send(after, threadId, id)).toEqual(first);
    after.archiveThread(threadId);
    expect(send(after, threadId, id)).toEqual(first);
    expect(runs(after, threadId)).toHaveLength(1);
  });

  test("a run that cannot start stores nothing and announces nothing, so sending again does both", () => {
    const core = pod();
    const threadId = chat(core);
    const id = newId("message");
    const start = core.runs.start.bind(core.runs);
    core.runs.start = () => { throw new Error("disk full"); };
    const events: HelmStreamEvent[] = [];
    core.subscribe((event) => events.push(event));
    expect(() => send(core, threadId, id)).toThrow("disk full");
    expect(messages(core, threadId)).toEqual([]);
    expect(events).toEqual([]);

    core.runs.start = start;
    expect(send(core, threadId, id)).toMatchObject({ message: { id }, runId: expect.any(String) });
    expect(messages(core, threadId)).toEqual(["yes"]);
    expect(runs(core, threadId)).toHaveLength(1);
    expect(events.map((event) => event.type)).toEqual(["message.created", "thread.updated", "run.started"]);
  });

  test("a steered message is not steered in twice; a follow-up keeps its own run", () => {
    const core = pod();
    const threadId = chat(core);
    const active = send(core, threadId, newId("message")).runId!;
    core.updateRunStatus(active, "running");
    let steers = 0;
    core.setSteerHandler(() => { steers++; return { runId: active }; });
    time.advance(1_000);
    const id = newId("message");
    const steered = send(core, threadId, id, "also this", { delivery: "steer" });
    expect(steered).toMatchObject({ runId: active, steered: true });
    time.advance(1_000);
    expect(send(core, threadId, id, "also this", { delivery: "steer" })).toEqual(steered);
    expect(steers).toBe(1);

    const later = newId("message");
    const followup = send(core, threadId, later, "then this", { delivery: "followup" });
    expect(followup.runId).not.toBe(active);
    time.advance(1_000);
    expect(send(core, threadId, later, "then this", { delivery: "followup" })).toEqual(followup);
    expect(runs(core, threadId)).toHaveLength(2);
  });
});

test("a queued run knows its own message, whatever the clocks and ids say", () => {
  const core = pod();
  const threadId = chat(core);
  // All in one millisecond, with ids from clients whose clocks are ahead and behind.
  const sent = [undefined, newId("message", Date.now() + 60_000), newId("message", 1), undefined].map((id) =>
    core.sendToThread(threadId, { ...(id && { id }), authorType: "owner", authorId: "owner", content: "go", delivery: "followup" }));
  for (const { message, runId } of sent) expect(core.threads.wakeMessageId({ id: runId!, threadId })).toBe(message.id);
});

describe("a message id already in use", () => {
  test("cannot read, move or overwrite a message of another chat or author", () => {
    const core = pod();
    const [mine, other] = [chat(core, "Mine"), chat(core, "Other")];
    const id = newId("message");
    send(core, other, id, "private");
    const attempts = [
      () => send(core, mine, id, "overwritten"),
      () => core.sendToThread(other, { id, authorType: "agent", authorId: "someone", content: "overwritten" }),
    ];
    for (const attempt of attempts) {
      let error: Error | undefined;
      try { attempt(); } catch (e) { error = e as Error; }
      expect(error).toMatchObject({ code: "conflict" });
      expect(error!.message).not.toContain("private");
    }
    expect(messages(core, mine)).toEqual([]);
    expect(messages(core, other)).toEqual(["private"]);
    expect(runs(core, mine)).toEqual([]);
  });

  test("by another pod: the synced message answers in its own chat, and no other chat can take the id", () => {
    const [a, b] = [pod(), pod()];
    const threadId = chat(a);
    const elsewhere = chat(a, "Elsewhere");
    syncPair(a, b);
    const id = newId("message");
    const first = send(a, threadId, id);
    syncPair(a, b);
    expect(send(b, threadId, id)).toEqual(first);
    expect(() => send(b, elsewhere, id)).toThrow("already in use");
    syncPair(a, b);
    for (const core of [a, b]) {
      expect(messages(core, threadId)).toEqual(["yes"]);
      expect(messages(core, elsewhere)).toEqual([]);
      expect(runs(core, threadId)).toHaveLength(1);
    }
  });

  test("sent through two pods before they synced, it is one message on both", () => {
    const [a, b] = [pod(), pod()];
    const threadId = chat(a);
    syncPair(a, b);
    const id = newId("message");
    send(a, threadId, id);
    send(b, threadId, id);
    syncPair(a, b);
    for (const core of [a, b]) expect(messages(core, threadId)).toEqual(["yes"]);
  });
});

test("a chat and a task created again with the same id stay one", () => {
  const core = pod();
  const thread = { id: newId("thread"), title: "Plan" };
  expect(core.createThread(thread)).toEqual(core.createThread(thread));
  const id = newId("task");
  const task = core.createTask({ title: "Ship" }, { id });
  expect(task.id).toBe(id);
  core.updateTask(id, { title: "Ship it" });
  expect(core.createTask({ title: "Ship" }, { id })).toMatchObject({ id, key: task.key, title: "Ship it" });
  expect(core.listTasks().items).toHaveLength(1);
});
