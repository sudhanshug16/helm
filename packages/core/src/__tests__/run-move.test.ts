import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, helmAgentTemplate, MAX_RUN_EPOCH, newId, type HelmStreamEvent, type OpLogEntry, type PodId } from "@helm/protocol";
import { HelmCore } from "../core";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { replicatedSnapshot, syncPair, testClock } from "./helpers";

const open: HelmCore[] = [];
afterEach(() => { for (const core of open.splice(0)) core.close(); });

/** `count` pods that know the same chat, with a run the first one works on. The first pod's id sorts first. */
function pods(count: number) {
  const time = testClock();
  const ids = Array.from({ length: count }, () => newId("pod")).sort();
  const cores = ids.map((podId) => new HelmCore({ podId, clock: time.clock }));
  open.push(...cores);
  const [first, ...others] = cores as [HelmCore, ...HelmCore[]];
  first.upsertRole({ role: helmAgentTemplate() });
  const task = first.createTask({ title: "Long work" });
  const thread = first.createThread({ taskId: task.id, title: "Work" });
  const run = first.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: thread.id, taskId: task.id });
  time.advance(1_000);
  first.updateRunStatus(run.id, "running");
  for (const other of others) syncPair(first, other);
  return { cores, time, task, thread, run };
}

const heard = (core: HelmCore): string[] => {
  const seen: string[] = [];
  core.subscribe((e: HelmStreamEvent) => { if (e.type.startsWith("run.")) seen.push(e.type); });
  return seen;
};

/** Every way to mix the chains, each in its own order. */
function* mixes(chains: OpLogEntry[][]): Generator<OpLogEntry[]> {
  if (chains.every((c) => !c.length)) yield [];
  for (const [i, chain] of chains.entries()) {
    if (!chain.length) continue;
    for (const rest of mixes(chains.map((c, j) => (i === j ? c.slice(1) : c)))) yield [chain[0]!, ...rest];
  }
}

/** The run's row after each order of delivery. */
function rowsInEveryOrder(reader: HelmCore, runId: string, chains: OpLogEntry[][]): unknown[] {
  const rows = new Map<string, unknown>();
  for (const ops of mixes(chains)) {
    reader.db.exec("SAVEPOINT delivery");
    for (const op of ops) expect(reader.applyRemoteOps([op]).applied).toBe(1);
    const row = reader.db.get("SELECT * FROM agent_runs WHERE id = ?", runId);
    rows.set(JSON.stringify(row), row);
    reader.db.exec("ROLLBACK TO delivery; RELEASE delivery");
  }
  return [...rows.values()];
}

describe("merging a run that moved", () => {
  test("a late write of the pod that lost it changes nothing, in every order of delivery", () => {
    const { cores: [laptop, server, reader], time, run } = pods(3) as { cores: [HelmCore, HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const known = reader.getSyncCursor();
    server.moveRun(run.id, { podId: server.podId, epoch: 2 });
    server.updateRunStatus(run.id, "running", { summary: "going on" });
    server.updateRunTokens(run.id, { inputTokens: 7 });
    // The laptop does not know, and its clock is an hour ahead.
    time.advance(3_600_000);
    laptop.updateRunTokens(run.id, { inputTokens: 1_000 });
    laptop.updateRunStatus(run.id, "failed", { summary: "old", error: "network" });

    const rows = rowsInEveryOrder(reader, run.id, [laptop.exportOpsSince(known), server.exportOpsSince(known)]);
    expect(rows).toEqual([expect.objectContaining({
      pod_id: server.podId, epoch: 2, status: "running", summary: "going on", error: null, finished_at: null, input_tokens: 7,
    })]);
  });

  test("two pods that took the same epoch: one of them has it for everyone, whoever wrote last or finished", () => {
    const { cores: [, low, high, reader], time, run } = pods(4) as { cores: [HelmCore, HelmCore, HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const known = reader.getSyncCursor();
    high.moveRun(run.id, { podId: high.podId, epoch: 2 });
    high.updateRunStatus(run.id, "running", { summary: "mine" });
    time.advance(1_000);
    low.moveRun(run.id, { podId: low.podId, epoch: 2 });
    low.updateRunStatus(run.id, "completed", { summary: "also mine" });

    const rows = rowsInEveryOrder(reader, run.id, [low.exportOpsSince(known), high.exportOpsSince(known)]);
    expect(rows).toEqual([expect.objectContaining({ pod_id: high.podId, epoch: 2, status: "running", summary: "mine", finished_at: null })]);
  });

  test("a cancellation from any epoch wins over everything", () => {
    const { cores: [laptop, server, phone, reader], time, run } = pods(4) as { cores: [HelmCore, HelmCore, HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const known = reader.getSyncCursor();
    phone.cancelRun(run.id);
    const cancelledAt = time.iso();
    time.advance(1_000);
    server.moveRun(run.id, { podId: server.podId, epoch: 2 });
    server.updateRunStatus(run.id, "completed");
    laptop.updateRunStatus(run.id, "completed");

    const rows = rowsInEveryOrder(reader, run.id, [laptop, server, phone].map((core) => core.exportOpsSince(known)));
    expect(rows).toEqual([expect.objectContaining({ pod_id: server.podId, epoch: 2, status: "cancelled", finished_at: cancelledAt })]);
  });
});

test("since when a pod has a run is the same everywhere, also where a later owner's op came first", () => {
  const { cores: [laptop, server], time, run } = pods(2) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
  time.advance(60_000);
  server.moveRun(run.id, { podId: server.podId, epoch: 2 });
  server.moveRun(run.id, { podId: laptop.podId, epoch: 3 });
  server.setRunPlaces({ pick: () => laptop.podId, computers: () => [] });
  const sent = server.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: run.threadId });
  expect(sent.podId).toBe(laptop.podId);
  const late = new HelmCore({ podId: newId("pod"), clock: time.clock });
  open.push(late);
  late.applyRemoteOps(server.exportOpsPage({}).ops.filter((op) => op.podId === server.podId));
  late.applyRemoteOps(laptop.exportOpsPage({}).ops);
  laptop.applyRemoteOps(server.exportOpsPage({}).ops);
  const began = time.clock().getTime() - 61_000;
  for (const core of [laptop, server, late]) {
    const since = (podId: PodId, epoch: number, runId = run.id) => core.runs.heldSince({ runId, epoch, podId });
    // Started, taken, and back where it began.
    expect([since(laptop.podId, 1), since(server.podId, 2), since(laptop.podId, 3)]).toEqual([began, began, began]);
    // A claim, which no op names.
    expect(since(server.podId, 4)).toBe(began);
    // Sent there by another pod, which cannot know whether the laptop is still there.
    expect(since(laptop.podId, 1, sent.id)).toBe(0);
  }
  // The laptop is there and says so, once; what it has itself needs no word.
  const ops = laptop.oplog.count();
  for (const id of [sent.id, sent.id, run.id]) laptop.runs.accept(id);
  expect(laptop.oplog.count()).toBe(ops + 1);
  expect(laptop.runs.get(sent.id)).toEqual(sent);
  expect(() => server.runs.accept(sent.id)).toThrow(/went on elsewhere/);
  for (const core of [server, late]) core.pullFrom(laptop);
  for (const core of [laptop, server, late]) {
    expect(core.runs.heldSince({ runId: sent.id, epoch: 1, podId: laptop.podId })).toBe(began + 61_000);
    expect(core.runs.get(sent.id)).toEqual(sent);
  }
  // That was one hold; the next one it is given is another.
  server.moveRun(sent.id, { podId: server.podId, epoch: 2 });
  server.moveRun(sent.id, { podId: laptop.podId, epoch: 3 });
  expect(server.runs.heldSince({ runId: sent.id, epoch: 3, podId: laptop.podId })).toBe(0);
});

describe("moveRun", () => {
  test("the run is queued on the new pod under the same id: it starts there, and is only updated elsewhere", () => {
    const { cores: [laptop, server, phone], thread, task, run } = pods(3) as { cores: [HelmCore, HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const events = { laptop: heard(laptop), server: heard(server), phone: heard(phone) };
    const before = server.getThread(thread.id);

    const moved = server.moveRun(run.id, { podId: server.podId, epoch: 2 });
    expect(moved).toMatchObject({ id: run.id, podId: server.podId, epoch: 2, status: "queued" });
    expect(moved.startedAt).toBe(laptop.runs.require(run.id).startedAt); // the turn takes as long as the owner waited
    phone.pullFrom(server);
    laptop.pullFrom(server);
    expect(events).toEqual({ laptop: ["run.updated"], server: ["run.started"], phone: ["run.updated"] });
    expect(server.getThread(thread.id)).toEqual(before);

    for (const core of [laptop, server, phone]) {
      expect(core.listRuns({ threadId: thread.id }).items).toEqual([moved]);
      expect(core.listActiveRuns()).toEqual([moved]);
      expect(core.runs.stats()).toMatchObject({ totals: { runs: 1 }, byStatus: { queued: 1, running: 0 } });
    }

    server.updateRunStatus(run.id, "running");
    server.updateRunStatus(run.id, "completed", { summary: "done" });
    laptop.pullFrom(server);
    expect(events.laptop).toEqual(["run.updated", "run.finished"]);
    const steps = laptop.getTask(task.id).breadcrumbs.map((b) => b.kind).filter((kind) => kind.startsWith("agent_run"));
    expect(steps).toEqual(["agent_run_started", "agent_run_finished"]);
    syncPair(laptop, server);
    expect(replicatedSnapshot(laptop)).toEqual(replicatedSnapshot(server));
  });

  test("a run that somebody else gives to this pod starts here", () => {
    const { cores: [laptop, server], run } = pods(2) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const events = heard(server);
    laptop.moveRun(run.id, { podId: server.podId, epoch: 2 });
    server.pullFrom(laptop);
    expect(events).toEqual(["run.started"]);
  });

  test("a pod that lost the run cannot change it, but can still cancel it", () => {
    const { cores: [laptop, server], run } = pods(2) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
    server.moveRun(run.id, { podId: server.podId, epoch: 2 });
    laptop.pullFrom(server);
    const ops = laptop.oplog.count();
    expect(() => laptop.updateRunStatus(run.id, "completed")).toThrow(/went on elsewhere/);
    expect(() => laptop.updateRunTokens(run.id, { inputTokens: 1 })).toThrow(/went on elsewhere/);
    expect(() => laptop.runs.setRoutedModel(run.id, "other")).toThrow(/went on elsewhere/);
    expect(laptop.oplog.count()).toBe(ops);
    expect(laptop.cancelRun(run.id)).toMatchObject({ status: "cancelled", podId: server.podId, epoch: 2 });
    server.pullFrom(laptop);
    expect(server.runs.get(run.id)?.status).toBe("cancelled");
    expect(() => server.moveRun(run.id, { podId: server.podId, epoch: 3 })).toThrow(/already cancelled/);
  });

  test("a restart goes on under the next epoch, and what still holds the old one is refused", () => {
    const { cores: [laptop], run } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    const events = heard(laptop);
    expect(laptop.moveRun(run.id, { podId: laptop.podId, epoch: 2 })).toMatchObject({ status: "queued", epoch: 2 });
    expect(events).toEqual(["run.started"]);
    expect(() => laptop.moveRun(run.id, { podId: laptop.podId, epoch: 2 })).toThrow(/already at epoch 2/);
    expect(() => laptop.updateRunStatus(run.id, "completed", { epoch: 1 })).toThrow(/went on elsewhere/);
    expect(() => laptop.updateRunTokens(run.id, { inputTokens: 1, epoch: 1 })).toThrow(/went on elsewhere/);
    expect(laptop.updateRunStatus(run.id, "running", { epoch: 2 }).status).toBe("running");
  });

  test("a run that never finishes fails instead of starting again for ever", () => {
    const { cores: [laptop], run } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    for (let epoch = 2; epoch <= MAX_RUN_EPOCH; epoch++) laptop.moveRun(run.id, { podId: laptop.podId, epoch });
    const events = heard(laptop);
    const failed = laptop.moveRun(run.id, { podId: laptop.podId, epoch: MAX_RUN_EPOCH + 1 });
    expect(failed).toMatchObject({ status: "failed", error: expect.stringContaining("without finishing"), finishedAt: expect.any(String) });
    expect(events).toEqual(["run.finished"]);
  });
});

describe("which computer takes a turn", () => {
  const register = (core: HelmCore, id: PodId, status: "online" | "offline" = "online") =>
    core.registerPod({ id, name: id, baseUrl: "http://127.0.0.1:1", capabilities: { os: "linux", arch: "x64" }, status });

  test("the one asked for, else the chat's own, else the first online in the owner's order, else this one", () => {
    const core = new HelmCore({ seedDefaults: true });
    open.push(core);
    const [server, away, asked] = [newId("pod"), newId("pod"), newId("pod")] as [PodId, PodId, PodId];
    const thread = core.createThread({ title: "Chat" });
    const pod = (targetPodId?: PodId) => core.runs.require(
      core.sendToThread(thread.id, { content: "hi", authorType: "owner", authorId: "owner", ...(targetPodId && { targetPodId }) }).runId!).podId;

    expect(pod()).toBe(core.podId);
    register(core, server);
    register(core, away, "offline");
    expect(pod()).toBe(core.podId); // "here" comes first unless the owner says otherwise
    core.setRunPlacement({ order: [away, server, "here"] });
    expect(pod()).toBe(server);
    register(core, server, "offline");
    expect(pod()).toBe(core.podId);
    core.setThreadPod(thread.id, away); // it waits for its computer
    expect(pod()).toBe(away);
    expect(pod(asked)).toBe(asked);
    core.setThreadPod(thread.id, null);
    expect(pod()).toBe(core.podId);
  });

  test("the pin and the order are set over RPC and synced, and a chat started from a pinned one is pinned too", async () => {
    const [a, b] = [new HelmCore({ seedDefaults: true }), new HelmCore()];
    open.push(a, b);
    const rpc = async (method: string, params: unknown = {}) => {
      const res = await dispatchRpc(createRpcHandlers(a), { id: "1", method, params });
      if (!res.ok) throw new Error(res.error.message);
      return res.result as Record<string, any>;
    };
    expect((await rpc("runPlacement.get")).placement).toEqual({ order: ["here"], off: [] });
    const placement = { order: [b.podId, "here"], off: [a.podId] };
    expect((await rpc("runPlacement.set", { placement })).placement).toEqual(placement);
    const { thread } = await rpc("threads.create", { title: "Mine", pinnedPodId: a.podId });
    expect(thread.pinnedPodId).toBe(a.podId);
    expect((await rpc("threads.create", { parentThreadId: thread.id })).thread.pinnedPodId).toBe(a.podId);
    const updated: (string | undefined)[] = [];
    a.subscribe((e) => { if (e.type === "thread.updated") updated.push(e.thread.pinnedPodId); });
    expect((await rpc("threads.setPod", { threadId: thread.id, podId: b.podId })).thread).toEqual({ ...thread, pinnedPodId: b.podId });
    expect(updated).toEqual([b.podId]);

    b.pullFrom(a);
    expect(b.getThread(thread.id)?.pinnedPodId).toBe(b.podId);
    expect(b.getRunPlacement()).toEqual(a.getRunPlacement());
    expect((await rpc("threads.setPod", { threadId: thread.id, podId: null })).thread.pinnedPodId).toBeUndefined();
  });
});
