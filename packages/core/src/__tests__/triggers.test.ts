import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLAIM_EPOCHS, DEFAULT_MAIN_AGENT_ID, helmAgentTemplate, matchesEvent, newId, NOBODY, RUN_TAKEN_UP_SUMMARY, runOnOf, SLACK_MENTIONS_TRIGGER_ID,
  SLACK_TRIGGER_ID, type AgentRun, type HelmStreamEvent, type PodId, type RunId, type Trigger, type TriggerId, type When,
} from "@helm/protocol";
import { HelmCore, MAX_JOINED_MESSAGES } from "../core";
import { LATEST_SCHEMA_VERSION, MIGRATIONS } from "../db/schema";
import { dueKey, eventKey } from "../repositories/triggers";
import { createRpcHandlers, dispatchRpc } from "../rpc";
import { replicatedSnapshot, syncPair, testClock } from "./helpers";

const open: HelmCore[] = [];
afterEach(() => { for (const core of open.splice(0)) core.close(); });

const DAILY: When = { kind: "repeat", cron: "0 9 * * *", timezone: "Europe/Berlin" };
const FAILED: When = { kind: "event", topic: "helm.run.failed", about: [] };
const NINE = new Date("2026-12-07T08:00:00.000Z");
const mine = (core: HelmCore) => core.listTriggers().filter((t) => t.id !== SLACK_TRIGGER_ID);

/** Pods that know the same chat and trigger. The clock stands a minute after the trigger was due. */
function pods(count: number, when: When = DAILY) {
  const time = testClock("2026-12-07T07:00:00.000Z");
  const cores = Array.from({ length: count }, () => newId("pod")).sort().map((podId) => new HelmCore({ podId, clock: time.clock }));
  open.push(...cores);
  const [first, ...others] = cores as [HelmCore, ...HelmCore[]];
  first.upsertRole({ role: helmAgentTemplate() });
  const thread = first.createThread({ title: "Mornings" });
  const trigger = first.saveTrigger({ name: "Morning", when, say: "Look at the pull requests", threadId: thread.id });
  for (const other of others) syncPair(first, other);
  time.set("2026-12-07T08:01:00.000Z");
  return { cores, time, thread, trigger };
}

const due = (core: HelmCore, trigger: Trigger, at = NINE, podId: PodId = NOBODY) => core.startOnce({
  threadId: trigger.threadId, key: dueKey(trigger.id, at), podId, triggerId: trigger.id, dueAt: at.toISOString(),
  message: { content: trigger.say, authorType: "system", authorId: trigger.id, authorName: trigger.name },
});
const happened = (core: HelmCore, trigger: Trigger, key: string, podId: PodId = NOBODY) => core.startOnce({
  threadId: trigger.threadId, key: eventKey(trigger.id, key), podId, triggerId: trigger.id, topic: "helm.run.failed",
  message: { content: `[helm] ${key}`, authorType: "system", authorId: trigger.id, authorName: trigger.name },
});
/** What the Hub's yes leads to. */
const take = (core: HelmCore, run: AgentRun): AgentRun => core.moveRun(run.id, { podId: core.podId, epoch: run.epoch + CLAIM_EPOCHS });
const streamed = (core: HelmCore) => {
  const events: [HelmStreamEvent, boolean][] = [];
  core.subscribe((e, remote) => events.push([e, remote]));
  return events;
};
const same = (...cores: HelmCore[]) => {
  for (const core of cores.slice(1)) syncPair(cores[0]!, core);
  for (const core of cores.slice(1)) syncPair(cores[0]!, core);
  for (const core of cores.slice(1)) expect(replicatedSnapshot(core)).toEqual(replicatedSnapshot(cores[0]!));
};

describe("a trigger", () => {
  test("only the named fields change, and `since` moves when it is made, switched on or gets another time", () => {
    const { cores: [core], time, trigger, thread } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    expect(trigger).toEqual({
      id: trigger.id, name: "Morning", enabled: true, when: DAILY, say: "Look at the pull requests", threadId: thread.id, homePodId: core.podId,
      since: "2026-12-07T07:00:00.000Z", createdAt: "2026-12-07T07:00:00.000Z", updatedAt: "2026-12-07T07:00:00.000Z",
    });
    const events = streamed(core);
    const ops = core.oplog.count();
    expect(core.saveTrigger({ id: trigger.id, name: "Morning", when: { ...DAILY } })).toEqual(trigger);
    expect(core.oplog.count()).toBe(ops);
    expect(events).toEqual([]);

    expect(core.saveTrigger({ id: trigger.id, say: "Look at the issues" })).toEqual({ ...trigger, say: "Look at the issues", updatedAt: time.iso() });
    expect(events).toEqual([[{ type: "trigger.updated", triggerId: trigger.id }, false]]);
    time.advance(1_000);
    expect(core.saveTrigger({ id: trigger.id, enabled: false }).since).toBe(trigger.since);
    time.advance(1_000);
    expect(core.saveTrigger({ id: trigger.id, enabled: true }).since).toBe(time.iso());
    time.advance(1_000);
    expect(core.saveTrigger({ id: trigger.id, when: { ...DAILY, cron: "0 10 * * *" } as When })).toMatchObject({ since: time.iso(), enabled: true });

    core.deleteTrigger(trigger.id);
    expect(mine(core)).toEqual([]);
    expect(core.getTrigger(trigger.id)?.deletedAt).toBe(time.iso());
    expect(() => core.saveTrigger({ id: trigger.id, name: "Again" })).toThrow(/not found/);
    expect(() => core.deleteTrigger(trigger.id)).toThrow(/not found/);
  });

  test("one that could do nothing is refused, and an event speaks for itself", () => {
    const { cores: [core], thread } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    expect(() => core.saveTrigger({ say: "Hi", threadId: thread.id })).toThrow(/needs `when`/);
    expect(() => core.saveTrigger({ when: DAILY, threadId: thread.id })).toThrow(/what Helm should do/);
    expect(() => core.saveTrigger({ when: DAILY, say: "Hi" })).toThrow(/needs a chat/);
    expect(() => core.saveTrigger({ when: DAILY, say: "Hi", threadId: newId("thread") as never })).toThrow(/thread not found/);
    expect(core.saveTrigger({ when: DAILY, say: "Look at the mail\nand more", threadId: thread.id }).name).toBe("Look at the mail");
    expect(core.saveTrigger({ when: FAILED, threadId: thread.id })).toMatchObject({ name: "helm.run.failed", say: "" });
  });

  test("its home is the computer that a message in its chat goes to, and never nobody", () => {
    const { cores: [core], trigger } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    const other = newId("pod") as PodId;
    core.setRunPlaces({ pick: () => other, computers: () => [] });
    expect(core.saveTrigger({ id: trigger.id, name: "A" }).homePodId).toBe(other);
    // The server is off and the laptop runs no agents: a message waits at the Hub for whoever comes.
    core.setRunPlaces({ pick: () => NOBODY, computers: () => [] });
    expect(core.saveTrigger({ id: trigger.id, name: "B" }).homePodId).toBe(core.podId);
  });

  test("S22: its time is changed on one computer and it is paused on another before they sync: both stay", () => {
    const { cores: [laptop, phone], time, trigger } = pods(2) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const later = { ...DAILY, cron: "30 9 * * *" };
    laptop.saveTrigger({ id: trigger.id, when: later });
    time.advance(5_000);
    phone.saveTrigger({ id: trigger.id, enabled: false });
    const events = streamed(phone);
    same(laptop, phone);
    expect(laptop.getTrigger(trigger.id)).toMatchObject({ when: later, enabled: false, say: trigger.say });
    expect(events).toEqual([[{ type: "trigger.updated", triggerId: trigger.id }, true]]);
  });
});

describe("startOnce", () => {
  test("two computers that write the same due time make one message and one turn, which one of them gets", () => {
    const { cores: [laptop, server, late], time, trigger, thread } = pods(3) as { cores: [HelmCore, HelmCore, HelmCore] } & ReturnType<typeof pods>;
    laptop.archiveThread(thread.id);
    time.advance(1_000);
    const run = due(laptop, trigger)!;
    expect(laptop.getThread(thread.id)?.status).toBe("active");
    expect(run).toMatchObject({ podId: NOBODY, epoch: 1, status: "queued", triggerId: trigger.id, dueAt: NINE.toISOString() });
    expect(due(laptop, trigger)).toBeUndefined();
    time.advance(1_000);
    expect(due(server, trigger)?.id).toBe(run.id);
    syncPair(laptop, server);
    take(server, server.runs.require(run.id));
    server.updateRunStatus(run.id, "running");
    time.advance(1_000);
    due(late, trigger); // it was cut off all the time
    same(laptop, server, late);

    expect(late.listRuns({ triggerId: trigger.id }).items).toMatchObject([{ id: run.id, podId: server.podId, epoch: 3, status: "running" }]);
    expect(late.listThreadMessages(thread.id).items.map((m) => [m.content, m.authorId])).toEqual([[trigger.say, trigger.id]]);
    expect(late.runs.lastDue(trigger.id)).toBe(NINE.toISOString());
    expect(late.runs.lastDue(newId("trigger"))).toBeUndefined();
  });

  test("an event has one turn, however many heard of it and whenever they did", () => {
    const { cores: [laptop, server], time, trigger, thread } = pods(2, FAILED) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const run = happened(laptop, trigger, "slack:C1:1700000000.1")!;
    time.advance(300_000); // the same one again, by another way: nothing of that time is in its ids
    expect(happened(laptop, trigger, "slack:C1:1700000000.1")).toBeUndefined();
    expect(happened(server, trigger, "slack:C1:1700000000.1")?.id).toBe(run.id);
    expect(happened(server, trigger, "slack:C1:1700000000.2")?.id).not.toBe(run.id);
    same(laptop, server);
    expect(laptop.listRuns({ threadId: thread.id }).items).toHaveLength(2);
    expect(laptop.threads.messageCount(thread.id)).toBe(2);
  });

  test("a message alone, and the turn that was still missing for it", () => {
    const { cores: [core], thread } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    const told = (wake: boolean) => core.startOnce({ threadId: thread.id, key: "link:hub:1", topic: "github.push", wake, message: { content: "[github] push", authorType: "team_member", authorId: "ann", authorName: "Ann" } });
    expect(told(false)).toBeUndefined();
    expect(told(false)).toBeUndefined();
    const run = told(true)!;
    expect(run).toMatchObject({ topic: "github.push", podId: core.podId, waiting: [core.listThreadMessages(thread.id).items[0]!.id] });
    expect(run.triggerId).toBeUndefined();
    expect(core.threads.messageCount(thread.id)).toBe(1);
  });

  test("all or nothing: without Helm there is no message either", () => {
    const core = new HelmCore();
    open.push(core);
    core.upsertRole({ role: helmAgentTemplate() });
    const thread = core.createThread({ title: "Chat" });
    core.db.run("DELETE FROM agent_roles");
    expect(() => core.startOnce({ threadId: thread.id, key: "x", message: { content: "x", authorType: "system", authorId: "x", authorName: "x" } })).toThrow(/agent role/);
    expect(core.threads.messageCount(thread.id)).toBe(0);
  });
});

describe("turns that nobody began", () => {
  test("a missed time is one line with its reason; the turn of that time beats it, and it beats one that only waits", () => {
    const { cores: [a, b, c], time, trigger } = pods(3) as { cores: [HelmCore, HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const events = streamed(a);
    const error = "Missed 3 times since Mon 7 December, 9:00: no computer was there.";
    for (const core of [a, a, b]) core.missRun({ trigger, at: NINE, error });
    expect(events.map(([e]) => e.type)).toEqual(["run.finished"]);
    expect(a.listRuns({ triggerId: trigger.id }).items).toEqual([expect.objectContaining({ status: "skipped", error, podId: NOBODY, dueAt: NINE.toISOString(), finishedAt: time.iso() })]);
    expect(a.listRuns({ triggerId: trigger.id }).items[0]!.startedAt).toBeUndefined();
    expect(a.listActiveRuns()).toEqual([]);
    expect(a.threads.messageCount(trigger.threadId)).toBe(0);
    expect(due(a, trigger)).toBeUndefined();

    time.advance(1_000);
    const queued = due(c, trigger)!;
    same(a, b, c);
    expect(c.runs.require(queued.id).status).toBe("skipped");

    // Another day one computer had it already when a second one said "missed".
    const tomorrow = new Date(NINE.getTime() + 86_400_000);
    const run = due(a, trigger, tomorrow)!;
    syncPair(a, b);
    take(b, b.runs.require(run.id));
    b.updateRunStatus(run.id, "running");
    time.advance(1_000);
    a.skipRun(run.id, { error: "Missed: no computer could do it in time." });
    same(a, b, c);
    expect(c.runs.require(run.id)).toMatchObject({ status: "running", podId: b.podId, epoch: 3 });
    expect(c.runs.require(run.id).error).toBeUndefined();
  });

  test("only a turn that never began, and that nobody else has, can be skipped", () => {
    const { cores: [a, b], trigger } = pods(2) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const run = due(a, trigger)!;
    syncPair(a, b);
    take(b, run);
    b.updateRunStatus(run.id, "running");
    expect(() => b.skipRun(run.id, { error: "late" })).toThrow(/has begun/);
    const other = due(a, trigger, new Date(NINE.getTime() + 60_000), b.podId)!;
    expect(() => a.skipRun(other.id, { error: "late" })).toThrow(/belongs to/);
    // Stop works from anywhere, as for every turn.
    expect(a.cancelRun(due(a, trigger, new Date(NINE.getTime() + 120_000))!.id)).toMatchObject({ status: "cancelled", podId: NOBODY, epoch: 1 });
  });

  test("S21: switched off, deleted or set to another time, its waiting turns are called off, and nobody wants one that is under way", () => {
    for (const change of [
      (core: HelmCore, id: TriggerId) => core.saveTrigger({ id, enabled: false }),
      (core: HelmCore, id: TriggerId) => core.saveTrigger({ id, when: { ...DAILY, cron: "0 10 * * *" } as When }),
      (core: HelmCore, id: TriggerId) => core.deleteTrigger(id),
    ]) {
      const { cores: [phone, cutOff], time, trigger, thread } = pods(2) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
      const run = due(phone, trigger)!;
      const asked = phone.sendToThread(thread.id, { content: trigger.say, authorType: "system", authorId: trigger.id, triggerId: trigger.id, targetPodId: NOBODY, delivery: "followup" });
      const answer = phone.sendToThread(thread.id, { content: "Hi", authorType: "owner", authorId: "owner", targetPodId: NOBODY });
      const taken = due(cutOff, trigger, NINE, cutOff.podId)!;
      expect(cutOff.stillWanted(taken)).toBe(true);
      time.advance(1_000);
      change(phone, trigger.id);
      expect(phone.runs.require(run.id)).toMatchObject({ status: "skipped", summary: "Called off" });
      // What the owner asked for himself goes on.
      for (const { runId } of [asked, answer]) expect(phone.runs.require(runId!)).toMatchObject({ status: "queued", podId: NOBODY });
      cutOff.pullFrom(phone);
      expect(cutOff.stillWanted(taken)).toBe(false);
      expect(cutOff.stillWanted(cutOff.runs.require(asked.runId!))).toBe(true);
    }
  });

  test("a turn without a trigger is always wanted, also when an event started it", () => {
    const { cores: [core], thread } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    const told = core.startOnce({ threadId: thread.id, key: "link:gh:1", topic: "github.pull_request.merged", podId: NOBODY, message: { content: "merged", authorType: "system", authorId: "github", authorName: "GitHub" } })!;
    expect(core.stillWanted(told)).toBe(true);
    expect(core.stillWanted({ ...told, triggerId: newId("trigger") as TriggerId })).toBe(false);
  });
});

describe("joinQueued", () => {
  test("one turn answers what waits behind it, the oldest first, 50 messages at most", () => {
    const { cores: [core], time, trigger } = pods(1, FAILED) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    const runs = Array.from({ length: 60 }, (_, i) => {
      time.advance(1);
      return happened(core, trigger, `event ${i}`, core.podId)!;
    });
    const all = runs.flatMap((run) => run.waiting!);
    const joined = core.joinQueued(runs[0]!);
    expect(joined.waiting).toEqual(all.slice(0, MAX_JOINED_MESSAGES));
    expect(core.listActiveRuns().map((run) => run.id)).toEqual([runs[0]!.id, ...runs.slice(50).map((run) => run.id)]);
    expect(core.runs.require(runs[7]!.id)).toMatchObject({ status: "cancelled", summary: RUN_TAKEN_UP_SUMMARY });
    core.updateRunStatus(joined.id, "running");
    core.updateRunStatus(joined.id, "completed");
    expect(core.joinQueued(runs[50]!).waiting).toEqual(all.slice(50));
  });

  test("it stands for the newest due time, and a late second writer takes nothing of that back", () => {
    const { cores: [server, late], time, trigger, thread } = pods(2) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const minute = (n: number) => new Date(NINE.getTime() + n * 60_000);
    const runs = [0, 1, 2].map((n) => take(server, due(server, trigger, minute(n))!));
    const joined = server.joinQueued(runs[0]!);
    expect(joined).toMatchObject({ dueAt: minute(2).toISOString(), waiting: runs.flatMap((run) => run.waiting!) });
    time.advance(5_000);
    due(late, trigger, minute(0));
    same(server, late);
    expect(late.runs.require(joined.id)).toEqual(joined);
    // A word of the owner that is left for this turn meanwhile.
    const { message } = server.sendToThread(thread.id, { content: "And the issues", authorType: "owner", authorId: "owner", wake: false });
    server.setRunWaiting(joined.id, [...joined.waiting!, message.id]);
    same(server, late);
    expect(late.runs.require(joined.id).waiting).toEqual([...joined.waiting!, message.id]);
  });

  test("turns without a trigger, of another one, of another computer, or that somebody asked for stay apart", () => {
    const { cores: [core], trigger, thread } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    const other = core.saveTrigger({ when: FAILED, threadId: thread.id });
    const ask = () => core.runs.require(core.sendToThread(thread.id, { content: trigger.say, authorType: "system", authorId: trigger.id, triggerId: trigger.id, delivery: "followup" }).runId!);
    const tell = (key: string) => core.startOnce({ threadId: thread.id, key, topic: "github.push", podId: core.podId, message: { content: key, authorType: "system", authorId: "github", authorName: "GitHub" } })!;
    const run = due(core, trigger, NINE, core.podId)!;
    const [asked, told] = [ask(), tell("one")];
    const rest = [asked, told, ask(), tell("two"), happened(core, other, "x", core.podId)!, due(core, trigger, new Date(NINE.getTime() + 60_000))!];
    for (const one of [run, asked, told]) expect(core.joinQueued(one)).toEqual(one);
    expect(core.listActiveRuns().map((r) => r.id).sort()).toEqual([run, ...rest].map((r) => r.id).sort());
  });
});

test("S20: the turn that caused a change is known, and whether an event of Helm itself or a trigger is behind it", () => {
  const { cores: [core], time, trigger, thread } = pods(1, FAILED) as { cores: [HelmCore] } & ReturnType<typeof pods>;
  const run = happened(core, trigger, "run.failed:1", core.podId)!;
  core.updateRunStatus(run.id, "running");
  const handoff = { originRunId: run.id, skill: "general", effort: "low" } as never;
  const worker = core.createThread({ title: "Worker", parentThreadId: thread.id, handoff });
  const start = (threadId: string) => core.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId }).id;
  const workerRun = start(worker.id);
  const plain = start(thread.id);

  // Worker's report (carries the worker's runId), a separate chat opened by the turn, another chat it wrote to, and a watcher follow-up.
  const report = core.sendToThread(thread.id, { authorType: "system", authorId: "helm-handoff", content: "Done.", runId: workerRun, delivery: "followup" }).runId!;
  const separate = core.createThread({ title: "Separate" });
  const opened = core.sendToThread(separate.id, { authorType: "owner", authorId: "owner", content: "Brief", runId: run.id, delivery: "followup" }).runId!;
  const other = core.createThread({ title: "Other" });
  const messaged = core.sendToThread(other.id, { authorType: "agent", authorId: DEFAULT_MAIN_AGENT_ID, content: "Follow up", runId: run.id, delivery: "followup" }).runId!;
  time.advance(1_000);
  const watched = core.sendToThread(thread.id, { authorType: "system", authorId: "t3-mcp-watcher", content: "Settled.", delivery: "followup" }).runId!;

  // A message the owner wrote begins something new, even in the same chat or through a Slack trigger; an external webhook trigger does not.
  const ownerInChat = core.sendToThread(thread.id, { authorType: "owner", authorId: "owner", content: "Run it", delivery: "followup" }).runId!;
  core.seedSlackTrigger({ force: true });
  const ownerInSlack = core.startOnce({
    threadId: core.getTrigger(SLACK_TRIGGER_ID)!.threadId, key: eventKey(SLACK_TRIGGER_ID, "slack:C1:1"),
    triggerId: SLACK_TRIGGER_ID, topic: "slack.message", podId: core.podId,
    message: { content: "[slack C1] run morning", authorType: "owner", authorId: "UOWNER", authorName: "Owner" },
  })!.id;
  const teammateInSlack = core.startOnce({
    threadId: core.getTrigger(SLACK_TRIGGER_ID)!.threadId, key: eventKey(SLACK_TRIGGER_ID, "slack:C1:2"),
    triggerId: SLACK_TRIGGER_ID, topic: "slack.message", podId: core.podId,
    message: { content: "[slack C1] hi", authorType: "team_member", authorId: "UTEAM", authorName: "Team" },
  })!.id;
  const webhookTrigger = core.saveTrigger({ name: "PRs", when: { kind: "event", topic: "github.**", about: [] }, say: "Review", threadId: other.id });
  const fromWebhook = core.startOnce({
    threadId: other.id, key: eventKey(webhookTrigger.id, "github:d1"), triggerId: webhookTrigger.id, topic: "github.pull_request.opened", podId: core.podId,
    message: { content: "[github acme/app] opened", authorType: "team_member", authorId: "bot", authorName: "Bot" },
  })!.id;

  expect([run.id, workerRun, report, opened, messaged, watched, plain, ownerInChat, ownerInSlack, teammateInSlack, fromWebhook, newId("run")].map((id) => core.startedByHelm(id)))
    .toEqual([true, true, true, true, true, true, false, false, false, false, false, false]);
  expect([run.id, workerRun, report, opened, messaged, watched, plain, ownerInChat, ownerInSlack, teammateInSlack, fromWebhook, newId("run")].map((id) => core.startedByTrigger(id)))
    .toEqual([true, true, true, true, true, true, false, false, false, true, true, false]);

  const task = core.createTask({ title: "Fix it", status: "working" });
  const events = streamed(core);
  core.updateTask(task.id, { title: "Fix it now" }, "helm", plain as RunId);
  core.moveTaskStatus(task.id, "blocked", "helm", "no key", run.id);
  core.moveTaskStatus(task.id, "working");
  expect(events.flatMap(([e]) => (e.type === "task.updated" ? [[e.changed, e.byRunId]] : []))).toEqual([[["title"], plain], [["status"], run.id], [["status"], undefined]]);
});

describe("where a chat runs", () => {
  test("only on one computer, or there first: one of the two, and a branch takes its parent's", () => {
    const { cores: [a, b], time, thread } = pods(2) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
    const at = (core: HelmCore, id = thread.id) => runOnOf(core.getThread(id)!);
    a.setThreadPod(thread.id, b.podId, false);
    expect(at(a)).toEqual({ podId: b.podId, only: false });
    expect(at(a, a.createThread({ parentThreadId: thread.id }).id)).toEqual({ podId: b.podId, only: false });
    expect(at(a, a.createThread({ parentThreadId: thread.id, pinnedPodId: a.podId }).id)).toEqual({ podId: a.podId, only: true });
    a.setThreadPod(thread.id, a.podId);
    expect(at(a)).toEqual({ podId: a.podId, only: true });
    expect(at(a, a.createThread({ parentThreadId: thread.id, firstPodId: b.podId }).id)).toEqual({ podId: b.podId, only: false });
    time.advance(1_000);
    b.setThreadPod(thread.id, b.podId, false); // it has not heard of that: the later choice counts, and as a whole
    same(a, b);
    expect(at(a)).toEqual({ podId: b.podId, only: false });
    a.setThreadPod(thread.id, null);
    expect(at(a)).toBeUndefined();
  });

  test("the chat's first computer while it is there; and nobody is here for the phone, a trigger or an event", () => {
    const { cores: [core], trigger, thread } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    const server = "pod_00000000000000000000000002" as PodId; // before this one by id
    const register = (status: "online" | "offline") => core.registerPod({ id: server, name: "server", baseUrl: "http://127.0.0.1:1", capabilities: { os: "linux", arch: "x64" }, status });
    register("online");
    const sent = (extra: object = {}) => core.runs.require(core.sendToThread(thread.id, { content: "Hi", authorType: "owner", authorId: "owner", ...extra }).runId!).podId;
    expect([sent(), sent({ fromPhone: true }), sent({ triggerId: trigger.id })]).toEqual([core.podId, server, server]);
    const told = core.startOnce({ threadId: thread.id, key: "x", topic: "github.push", message: { content: "x", authorType: "system", authorId: "x", authorName: "x" } });
    expect(told?.podId).toBe(server);
    core.setThreadPod(thread.id, server, false);
    expect(sent()).toBe(server);
    register("offline");
    expect(sent()).toBe(core.podId);
    core.setThreadPod(thread.id, server);
    expect(sent()).toBe(server);
  });

  test("over RPC: the phone says so, its time zone is the owner's, and a chat can be made to run somewhere first", async () => {
    const { cores: [core], thread } = pods(1) as { cores: [HelmCore] } & ReturnType<typeof pods>;
    const rpc = async (method: string, params: unknown) => {
      const res = await dispatchRpc(createRpcHandlers(core), { id: "1", method, params });
      if (!res.ok) throw new Error(res.error.message);
      return res.result as Record<string, any>;
    };
    const asked: boolean[] = [];
    core.setRunPlaces({ pick: (_thread, { here }) => (asked.push(here), core.podId), computers: () => [] });
    expect(core.ownerTimezone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
    await rpc("threads.send", { threadId: thread.id, content: "Hi", from: "phone", timezone: "Asia/Kolkata" });
    await rpc("threads.send", { threadId: thread.id, content: "Hi", timezone: "Nowhere/City" });
    expect(asked).toEqual([false, true]);
    expect(core.ownerTimezone()).toBe("Asia/Kolkata");
    const ops = core.oplog.count();
    core.noteTimezone("Asia/Kolkata");
    expect(core.oplog.count()).toBe(ops);

    const podId = newId("pod");
    expect((await rpc("threads.create", { title: "There", firstPodId: podId })).thread.firstPodId).toBe(podId);
    expect((await rpc("threads.setPod", { threadId: thread.id, podId, only: false })).thread).toMatchObject({ firstPodId: podId });
    expect((await rpc("threads.setPod", { threadId: thread.id, podId })).thread).toMatchObject({ pinnedPodId: podId });
  });
});

describe("the Slack trigger", () => {
  const rule = (core: HelmCore, over: { id?: string; name?: string; source?: string; matchPattern?: string; action?: string; priority?: number; enabled?: boolean }) => {
    const id = over.id ?? newId("rule");
    core.oplog.commit("event_routing_rules", id, "upsert", {
      id,
      name: over.name ?? "r",
      enabled: over.enabled ?? true,
      source: over.source ?? "slack",
      match_pattern: over.matchPattern ?? "**",
      target_role_id: DEFAULT_MAIN_AGENT_ID,
      action: over.action ?? "wake_role",
      project_id: null,
      priority: over.priority ?? 0,
      deleted_at: null,
    });
  };
  /** Which triggers start for a message in `channel`. */
  const starts = (core: HelmCore, channel: string, topic = "slack.message") =>
    core.listTriggers().filter((t) => t.enabled && matchesEvent(t.when, { topic, about: channel })).map((t) => t.id);

  test("not seeded without Slack; once Slack connects, two pods converge on one and owner edits stay", () => {
    const [a, b] = [new HelmCore({ seedDefaults: true }), new HelmCore({ seedDefaults: true })];
    open.push(a, b);
    expect(a.listTriggers()).toEqual([]);
    expect(b.listTriggers()).toEqual([]);
    a.seedSlackTrigger({ force: true });
    b.seedSlackTrigger({ force: true });
    expect(a.listTriggers()).toEqual([expect.objectContaining({
      id: SLACK_TRIGGER_ID, name: "Slack", enabled: true, say: "", when: { kind: "event", topic: "slack.*", about: [] },
      threadId: a.ensureRoleMainThread().id, homePodId: a.podId, since: "1970-01-01T00:00:00.000Z",
    })]);
    a.saveTrigger({ id: SLACK_TRIGGER_ID, enabled: false });
    const ops = a.oplog.count();
    a.seedSlackTrigger({ force: true });
    expect(a.oplog.count()).toBe(ops);
    same(a, b);
    expect(b.listTriggers()).toMatchObject([{ id: SLACK_TRIGGER_ID, enabled: false }]);
    b.deleteTrigger(SLACK_TRIGGER_ID);
    b.seedSlackTrigger({ force: true });
    expect(b.listTriggers()).toEqual([]);
  });

  test("S18: a channel that was left out stays so, except for messages that name @helm", () => {
    const core = new HelmCore();
    open.push(core);
    core.ensureDefaultMainAgent(); // the trigger is a seed already, as on a new computer before the old rules came
    rule(core, { name: "catch-all", source: "all", matchPattern: "**", priority: -100 });
    rule(core, { name: "quiet", matchPattern: "C0LOUD:**", action: "ignore", priority: 10 });
    rule(core, { name: "named", matchPattern: "C0LOUD:**@helm**", priority: 20 });
    rule(core, { name: "never", matchPattern: "C0OFF:**", action: "ignore", priority: 10 });
    rule(core, { name: "other", source: "github", matchPattern: "acme/api:**", action: "ignore" });
    core.seedSlackTrigger();
    expect(core.getTrigger(SLACK_TRIGGER_ID)?.when).toEqual({ kind: "event", topic: "slack.*", about: ["!C0LOUD", "!C0OFF"] });
    expect(core.getTrigger(SLACK_MENTIONS_TRIGGER_ID)).toMatchObject({ enabled: true, when: { kind: "event", topic: "slack.mention", about: ["C0LOUD"] } });
    for (const topic of ["slack.message", "slack.mention"]) expect(starts(core, "C0ANY", topic)).toEqual([SLACK_TRIGGER_ID]);
    expect(starts(core, "C0LOUD")).toEqual([]);
    expect(starts(core, "C0LOUD", "slack.mention")).toEqual([SLACK_MENTIONS_TRIGGER_ID]);
    expect(starts(core, "C0OFF", "slack.mention")).toEqual([]);

    // It is the owner's now: rules are never read again.
    core.saveTrigger({ id: SLACK_TRIGGER_ID, when: { kind: "event", topic: "slack.*", about: [] } });
    core.seedSlackTrigger();
    expect(starts(core, "C0OFF")).toEqual([SLACK_TRIGGER_ID]);
  });

  test("it is off where no rule woke Helm for Slack", () => {
    const core = new HelmCore();
    open.push(core);
    core.ensureDefaultMainAgent();
    rule(core, { name: "named", matchPattern: "**@helm**" });
    core.seedSlackTrigger();
    expect(core.getTrigger(SLACK_TRIGGER_ID)).toMatchObject({ enabled: false });
  });
});

describe("S22: data from before triggers", () => {
  test("a new computer loads rules, events' turns and chats kept on one computer, and passes them on", () => {
    const time = testClock();
    const old = new HelmCore({ seedDefaults: true, clock: time.clock });
    open.push(old);
    const ruleId = newId("rule");
    old.oplog.commit("event_routing_rules", ruleId, "upsert", {
      id: ruleId, name: "Ops", enabled: true, source: "slack", match_pattern: "C0OPS:**",
      target_role_id: DEFAULT_MAIN_AGENT_ID, action: "create_task", project_id: null, priority: 0, deleted_at: null,
    });
    const thread = old.createThread({ title: "Kept", pinnedPodId: old.podId });
    const runId = newId("run");
    const at = time.clock().toISOString();
    old.oplog.commit("agent_runs", runId, "upsert", {
      id: runId, agent_id: DEFAULT_MAIN_AGENT_ID, thread_id: thread.id, task_id: null,
      pod_id: old.podId, epoch: 1, stays: 0, status: "completed", model: "m",
      input_tokens: 0, output_tokens: 0, cached_tokens: 0, estimated_cost_usd: 0,
      trigger_event_id: newId("event"), started_at: at, finished_at: at, summary: null, error: null, created_at: at,
    });
    const [fresh, next] = [new HelmCore({ clock: time.clock }), new HelmCore({ clock: time.clock })];
    open.push(fresh, next);
    for (const [to, from] of [[fresh, old], [next, fresh]] as const) expect(to.pullFrom(from).rejected).toEqual([]);
    expect(next.getThread(thread.id)?.pinnedPodId).toBe(old.podId);
    expect(next.runs.require(runId)).toMatchObject({ status: "completed" });
    expect(replicatedSnapshot(next)).toEqual(replicatedSnapshot(old));
  });

  test("a database of the version before opens with everything in it", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-m021-"));
    try {
      const path = join(dir, "helm.db");
      const raw = new Database(path);
      for (const m of MIGRATIONS.filter((x) => x.version <= 20)) raw.exec(m.sql);
      raw.exec("PRAGMA user_version = 20");
      const at = "2026-12-30T10:00:00.000Z";
      raw.run("INSERT INTO threads (id, role_id, title, kind, status, pinned_pod_id, created_at, updated_at) VALUES ('thr_A', 'agt_x', 'Chat', 'side_chat', 'active', 'pod_x', ?, ?)", [at, at]);
      raw.run("INSERT INTO agent_runs (id, agent_id, thread_id, pod_id, status, model, trigger_event_id, created_at) VALUES ('run_1', 'agt_x', 'thr_A', 'pod_x', 'completed', 'm', 'evt_1', ?)", [at]);
      raw.close();
      const core = new HelmCore({ path });
      open.push(core);
      expect(core.getThread("thr_A")).toMatchObject({ title: "Chat", pinnedPodId: "pod_x" });
      expect(core.runs.get("run_1")).toMatchObject({ status: "completed" });
      expect(core.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_inbox'")).toBeUndefined();
      expect(core.listTriggers()).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a v0.2.25 database (version 19) runs migrations 20 and 21 in order and keeps everything in it", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-m019-to-21-"));
    try {
      const path = join(dir, "helm.db");
      const raw = new Database(path);
      for (const m of MIGRATIONS.filter((x) => x.version <= 19)) raw.exec(m.sql);
      raw.exec("PRAGMA user_version = 19");
      const at = "2026-12-20T09:00:00.000Z";
      raw.run(
        `INSERT INTO agent_roles (id, slug, name, kind, system_instructions, model_config_json, policy_profile_json, created_at, updated_at)
         VALUES (?, 'helm', 'Helm', 'permanent', '', '{"provider":"anthropic","model":"claude-opus-4-6"}', '{"trustLevel":"autonomous","maxSteps":20,"allowExternalActions":true,"requireApprovalFor":[]}', ?, ?)`,
        [DEFAULT_MAIN_AGENT_ID, at, at],
      );
      raw.run("INSERT INTO threads (id, role_id, title, kind, status, created_at, updated_at) VALUES ('thr_V19', ?, 'Existing chat', 'side_chat', 'active', ?, ?)", [DEFAULT_MAIN_AGENT_ID, at, at]);
      raw.run("INSERT INTO thread_messages (id, thread_id, author_type, author_id, author_name, content, created_at) VALUES ('msg_V19', 'thr_V19', 'owner', 'owner', 'Owner', 'Keep this', ?)", [at]);
      raw.run("INSERT INTO agent_runs (id, agent_id, thread_id, pod_id, status, model, trigger_event_id, created_at) VALUES ('run_V19', ?, 'thr_V19', 'pod_old', 'completed', 'm', 'evt_old', ?)", [DEFAULT_MAIN_AGENT_ID, at]);
      raw.run("INSERT INTO event_inbox (id, source, connector_id, dedupe_key, payload_json, received_at) VALUES ('evt_old', 'slack', 'con_1', 'k1', '{}', ?)", [at]);
      raw.close();

      const core = new HelmCore({ path });
      open.push(core);
      expect(core.db.get<{ user_version: number }>("PRAGMA user_version")?.user_version).toBe(LATEST_SCHEMA_VERSION);
      expect(core.getThread("thr_V19")).toMatchObject({ title: "Existing chat", status: "active" });
      expect(core.threads.transcript("thr_V19").map((m) => m.content)).toEqual(["Keep this"]);
      expect(core.runs.get("run_V19")).toMatchObject({ status: "completed", epoch: 1 });
      expect(core.db.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'event_inbox'")).toBeUndefined();
      // Both migration 20 (`stalls`, `pinned_pod_id`) and migration 21 (`triggers`, `first_pod_id`) work on the upgraded DB.
      const nextChat = core.createThread({ title: "After upgrade", firstPodId: core.podId });
      expect(core.getThread(nextChat.id)?.firstPodId).toBe(core.podId);
      const trig = core.saveTrigger({ name: "Daily", when: { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" }, say: "Check", threadId: nextChat.id });
      expect(core.listTriggers().map((t) => t.id)).toEqual([trig.id]);
      const claimed = core.startOnce({
        threadId: nextChat.id, key: dueKey(trig.id, new Date("2026-12-21T09:00:00.000Z")), triggerId: trig.id,
        dueAt: "2026-12-21T09:00:00.000Z", podId: NOBODY,
        message: { content: "Check", authorType: "system", authorId: trig.id, authorName: trig.name },
      })!;
      // Moving a queued turn from NOBODY does not increment `stalls`.
      const moved = core.moveRun(claimed.id, { podId: core.podId, epoch: 3 });
      expect(moved.stalls).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("startOnce keeps messages written in the same millisecond in write order", () => {
  const { cores: [core], trigger, thread } = pods(1, FAILED) as { cores: [HelmCore] } & ReturnType<typeof pods>;
  const labels = Array.from({ length: 30 }, (_, n) => `event-${n}`);
  for (const label of labels) {
    core.startOnce({
      threadId: thread.id, key: eventKey(trigger.id, label), triggerId: trigger.id, topic: "github.issue_comment.created", podId: core.podId,
      message: { content: label, authorType: "team_member", authorId: "alice", authorName: "Alice" },
    });
  }
  expect(core.threads.transcript(thread.id).map((m) => m.content)).toEqual(labels);
});

test("stillWanted suppresses an older queued due run only when a newer multi-miss line actually covers its slot", () => {
  const { cores: [a, b], thread } = pods(2, FAILED) as { cores: [HelmCore, HelmCore] } & ReturnType<typeof pods>;
  const every5 = a.saveTrigger({ name: "Every 5m", when: { kind: "repeat", cron: "*/5 * * * *", timezone: "UTC" }, say: "Tick", threadId: thread.id });
  b.pullFrom(a);
  const t0 = new Date("2027-01-04T09:00:00.000Z");
  const t9 = new Date("2027-01-04T09:45:00.000Z");
  // Pod A writes 09:00 offline; Pod B misses 09:00..09:45 as one 10-slot multi-miss line.
  const coveredRun = a.startOnce({
    threadId: thread.id, key: dueKey(every5.id, t0), triggerId: every5.id, dueAt: t0.toISOString(), podId: NOBODY,
    message: { content: every5.say, authorType: "system", authorId: every5.id, authorName: every5.name },
  })!;
  expect(a.stillWanted(coveredRun)).toBe(true);
  b.missRun({ trigger: every5, at: t9, error: "Missed 10 times since Mon 4 January, 9:00: no computer was there." });
  b.pullFrom(a);
  expect(b.stillWanted(b.runs.require(coveredRun.id))).toBe(false);
  // A queued 09:50 run followed by a 6-slot miss ending at 10:20 (covering 09:55..10:20 only) is NOT covered.
  const t50 = new Date("2027-01-04T09:50:00.000Z");
  const t1020 = new Date("2027-01-04T10:20:00.000Z");
  const earlierQueued = b.startOnce({
    threadId: thread.id, key: dueKey(every5.id, t50), triggerId: every5.id, dueAt: t50.toISOString(), podId: NOBODY,
    message: { content: every5.say, authorType: "system", authorId: every5.id, authorName: every5.name },
  })!;
  b.missRun({ trigger: every5, at: t1020, error: "Missed 6 times since Mon 4 January, 9:55: Helm Hub did not answer." });
  expect(b.stillWanted(b.runs.require(earlierQueued.id))).toBe(true);
});
