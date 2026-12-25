/** Sending again after a lost reply, over the pod's RPC and with its real agent runtime. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { helmAgentTemplate, newId } from "@helm/protocol";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

let t: TestDaemon;
/** Runs on a chat that says WAIT answer once `release` is called. */
let release: () => void;
let gate: Promise<void>;
const hold = () => { gate = new Promise((resolve) => { release = resolve; }); };
beforeAll(async () => {
  hold();
  t = await startDaemon({ script: async (req) => {
    if (JSON.stringify(req.messages).includes("WAIT")) await gate;
    return { text: "done" };
  } });
  t.daemon.core.upsertRole({ role: helmAgentTemplate() });
});
afterAll(async () => {
  release();
  await t.stop();
  cleanupDirs();
});

const chat = async () => (await t.rpc("threads.create", { title: "Chat" })).thread.id as string;
const owners = (threadId: string) => t.daemon.core.threads.transcript(threadId).filter((m) => m.authorType === "owner").map((m) => m.content);
const runs = (threadId: string) => t.daemon.core.listRuns({ threadId }).items;

test("two requests at once with one id: one message, one run, the same answer", async () => {
  const threadId = await chat();
  const params = { threadId, messageId: newId("message"), content: "hello" };
  const [a, b] = await Promise.all([t.rpc("threads.send", params), t.rpc("threads.send", params)]);
  expect(a.message.id).toBe(params.messageId);
  expect(b).toEqual(a);
  await t.daemon.runtime.waitForRun(a.runId);
  expect((await t.rpc("threads.send", params)).runId).toBe(a.runId);
  expect(owners(threadId)).toEqual(["hello"]);
  expect(runs(threadId)).toHaveLength(1);
});

test("the resend arrives as a steer, because the first attempt's run is going by then", async () => {
  hold();
  const threadId = await chat();
  const params = { threadId, messageId: newId("message"), content: "WAIT for me" };
  const first = await t.rpc("threads.send", params);
  await until(() => t.daemon.core.runs.get(first.runId)?.status === "running");
  const again = await t.rpc("threads.send", { ...params, delivery: "steer" });
  expect(again).toMatchObject({ message: { id: params.messageId }, runId: first.runId });
  expect(owners(threadId)).toEqual(["WAIT for me"]);
  expect(runs(threadId)).toHaveLength(1);
  release();
  await t.daemon.runtime.waitForRun(first.runId);
});

test("without an id (an older app) every request posts", async () => {
  const threadId = await chat();
  await t.rpc("threads.send", { threadId, content: "yes", wake: false });
  await t.rpc("threads.send", { threadId, content: "yes", wake: false });
  expect(owners(threadId)).toEqual(["yes", "yes"]);
});

test("run.dispatch: a repeated message id, and a repeated Retry, start one run", async () => {
  // A voice retry may transcribe the same recording a little differently: the id decides.
  const messageId = newId("message");
  const first = await t.rpc("run.dispatch", { content: "Book a flight", messageId });
  expect(first.messageId).toBe(messageId);
  expect(await t.rpc("run.dispatch", { content: "Book a flight.", messageId })).toEqual(first);
  expect(owners(first.threadId)).toEqual(["Book a flight"]);
  await t.daemon.runtime.waitForRun(first.runId);

  const { task } = await t.rpc("tasks.create", { title: "Trip" });
  const onTask = { content: "Start", taskId: task.id, messageId: newId("message") };
  expect(await t.rpc("run.dispatch", onTask)).toEqual(await t.rpc("run.dispatch", onTask));
  expect(t.daemon.core.listThreads({ taskId: task.id }).items).toHaveLength(1);

  const threadId = await chat();
  hold();
  await t.rpc("threads.send", { threadId, content: "WAIT", wake: false });
  const retry = await t.rpc("run.dispatch", { threadId });
  expect(await t.rpc("run.dispatch", { threadId })).toEqual(retry);
  release();
  await t.daemon.runtime.waitForRun(retry.runId);
  const later = await t.rpc("run.dispatch", { threadId });
  expect(later.runId).not.toBe(retry.runId);
});

test("board.dispatch: a repeated request wakes Helm once, also when the first attempt stopped before waking", async () => {
  const id = newId("task");
  const [one, two] = [await t.rpc("tasks.create", { id, title: "Ship" }), await t.rpc("tasks.create", { id, title: "Ship" })];
  expect(two).toEqual(one);
  const params = { taskId: id, requestId: id };
  const first = await t.rpc("board.dispatch", params);
  expect(first.runId).toBeDefined();
  const again = await t.rpc("board.dispatch", params);
  expect(again).toMatchObject({ threadId: first.threadId, runId: first.runId, matchedRuleId: first.matchedRuleId, action: first.action });
  expect(owners(first.threadId)).toHaveLength(1);
  expect(runs(first.threadId)).toHaveLength(1);
  // Dispatching it once more on purpose.
  expect((await t.rpc("board.dispatch", { taskId: id })).runId).not.toBe(first.runId);

  const { task } = await t.rpc("tasks.create", { title: "Interrupted" });
  const { core } = t.daemon;
  const start = core.runs.start.bind(core.runs);
  core.runs.start = () => { throw new Error("stopped"); };
  const retry = { taskId: task.id, requestId: "r1" };
  try {
    expect((await t.rpc("board.dispatch", retry)).runId).toBeUndefined();
  } finally {
    core.runs.start = start;
  }
  const woken = await t.rpc("board.dispatch", retry);
  expect(woken.runId).toBeDefined();
  expect(owners(woken.threadId)).toHaveLength(1);
  expect(runs(woken.threadId)).toHaveLength(1);
});
