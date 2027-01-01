import { afterAll, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, newId, SLACK_TRIGGER_ID, type AgentRun, type PodId, type ThreadId, type Trigger, type TriggerId, type TriggerView } from "@helm/protocol";
import { eventKey } from "@helm/core";
import type { ToolContext } from "../agents/tool-registry";
import { momentOf, triggerInOneLine } from "../agents/trigger-tools";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";

afterAll(() => cleanupDirs());

const OWNER = { type: "owner" as const, id: "owner", name: "Owner" };
const ANY = { order: [], off: [] };

async function call(t: TestDaemon, name: string, input: object = {}, ctx: Partial<ToolContext> = {}): Promise<any> {
  const res = await t.daemon.tools.invoke(`helm_schedule_${name}`, input, { requester: OWNER, roleId: DEFAULT_MAIN_AGENT_ID as ToolContext["roleId"], ...ctx });
  if (res.status !== "ok") throw new Error(res.status === "error" ? res.error : res.reason);
  return res.output;
}
const saved = async (t: TestDaemon, input: object, ctx?: Partial<ToolContext>): Promise<Trigger> => t.daemon.core.getTrigger((await call(t, "save", input, ctx)).id)!;
/** The day after tomorrow, as its date. */
const soon = () => new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);

function addComputer(t: TestDaemon, name: string): PodId {
  const id = newId("pod") as PodId;
  t.daemon.core.registerPod({ ...t.daemon.mesh.selfInfo(), id, name, baseUrl: "http://127.0.0.1:1" });
  return id;
}

test("a local time is the moment when the clocks there show it", () => {
  expect(momentOf("2027-01-02T17:00", "Asia/Kolkata")).toBe("2027-01-02T11:30:00.000Z");
  expect(momentOf("2027-07-02T17:00:30", "America/New_York")).toBe("2027-07-02T21:00:30.000Z");
  expect(momentOf("2027-01-02T17:00", "UTC")).toBe("2027-01-02T17:00:00.000Z");
  // Berlin, the days on which its clocks change, and the hours around that.
  expect(momentOf("2027-03-28T01:30", "Europe/Berlin")).toBe("2027-03-28T00:30:00.000Z");
  expect(momentOf("2027-03-28T02:30", "Europe/Berlin")).toBe("2027-03-28T01:30:00.000Z"); // never: 3:30
  expect(momentOf("2027-03-28T03:30", "Europe/Berlin")).toBe("2027-03-28T01:30:00.000Z");
  expect(momentOf("2027-10-31T02:30", "Europe/Berlin")).toBe("2027-10-31T00:30:00.000Z"); // twice: the first
  expect(momentOf("2027-10-31T03:30", "Europe/Berlin")).toBe("2027-10-31T02:30:00.000Z");
});

test("a schedule is one sentence: when, the next time, and where", () => {
  const [server, home] = [newId("pod") as PodId, newId("pod") as PodId];
  const now = new Date("2027-01-01T12:00:00Z");
  const line = (view: Partial<TriggerView>) => triggerInOneLine({
    enabled: true, inWords: "Weekdays at 9:00 (Kolkata)", when: { kind: "repeat", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" },
    next: "2027-01-04T03:30:00.000Z", homePodId: home, ...view,
  } as TriggerView, now, (id) => ({ [server]: "the server", [home]: "desk" })[id as string]);
  expect(line({ runOn: { podId: server, only: true } })).toBe("Weekdays at 9:00 (Kolkata), next Monday 4 January, only on the server");
  expect(line({})).toBe("Weekdays at 9:00 (Kolkata), next Monday 4 January, on desk");
  expect(line({ runOn: { podId: server, only: false } })).toEndWith(", on the server if it is there, else on another computer");
  expect(line({ enabled: false, next: undefined })).toBe("Weekdays at 9:00 (Kolkata), switched off, on desk");
  expect(line({ waits: "Waits for Helm Hub, which does not answer." })).toBe("Weekdays at 9:00 (Kolkata), next Monday 4 January, on desk. Waits for Helm Hub, which does not answer.");
  // The day is the one there, and the time is said when the words do not.
  expect(line({ inWords: "Every 30 minutes", when: { kind: "repeat", cron: "*/30 * * * *", timezone: "Asia/Kolkata" }, next: "2027-01-01T20:30:00.000Z" }))
    .toBe("Every 30 minutes, next Saturday 2 January at 2:00, on desk");
  const once = (at: string): Partial<TriggerView> => ({ inWords: "Once, then", when: { kind: "once", at, timezone: "UTC" }, next: undefined });
  expect(line(once("2027-01-02T17:00:00.000Z"))).toBe("Once, then, on desk");
  expect(line(once("2026-12-31T17:00:00.000Z"))).toBe("Once, then, over");
});

test("a reminder comes where it was asked for, a repeat and an event have a chat of their own", async () => {
  const t = await startDaemon();
  try {
    const { core } = t.daemon;
    core.noteTimezone("Asia/Kolkata");
    const chat = core.createThread({ title: "Plans" });
    const worker = core.createThread({ title: "Research", parentThreadId: chat.id, handoff: { originRunId: newId("run"), skill: "general", effort: "high" } });
    const own = (id: TriggerId) => `thr_${id.slice(4)}`;
    const day = soon();

    const answer = await call(t, "save", { say: "Call the dentist", once: `${day}T17:00` }, { threadId: chat.id });
    expect(answer).toMatchObject({ name: "Call the dentist", saved: expect.stringContaining(", on test-pod"), chat: expect.stringContaining(chat.id) });
    const reminder = core.getTrigger(answer.id)!;
    expect(reminder).toMatchObject({ threadId: chat.id, when: { kind: "once", at: `${day}T11:30:00.000Z`, timezone: "Asia/Kolkata" } });
    expect((await saved(t, { say: "Look at it", once: `${day} 08:00`, timezone: "UTC" }, { threadId: worker.id })))
      .toMatchObject({ threadId: chat.id, when: { at: `${day}T08:00:00.000Z`, timezone: "UTC" } });
    const elsewhere = await saved(t, { say: "From outside", once: `${day}T08:00:00+02:00` }); // another program asks: no chat
    expect(elsewhere).toMatchObject({ threadId: own(elsewhere.id), when: { at: `${day}T06:00:00.000Z` } });

    // A time that says how far it is from UTC is that moment, whatever the zone.
    for (const [once, at] of [["T17:00:00Z", "17:00"], ["T17:00Z", "17:00"], [" 17:00:00.000Z", "17:00"], ["T17:00:00+05:30", "11:30"], ["T17:00+05:30", "11:30"], ["T17:00-03:00", "20:00"]]) {
      expect(await saved(t, { say: "x", once: `${day}${once}`, timezone: "Europe/Berlin" })).toMatchObject({ when: { kind: "once", at: `${day}T${at}:00.000Z`, timezone: "Europe/Berlin" } });
    }

    const daily = await saved(t, { name: "Morning", say: "Sum up my pull requests", repeat: "0 9 * * 1-5" }, { threadId: chat.id });
    expect(daily).toMatchObject({ threadId: own(daily.id), when: { kind: "repeat", cron: "0 9 * * 1-5", timezone: "Asia/Kolkata" } });
    const merged = await saved(t, { say: "Say what changed", event: { topic: "github.pull_request.merged", about: ["acme/*"] } }, { threadId: chat.id });
    expect(merged).toMatchObject({ threadId: own(merged.id), when: { kind: "event", topic: "github.pull_request.merged", about: ["acme/*"] } });

    // Only what is named changes. A reminder that becomes a repeat leaves the chat.
    expect(await saved(t, { id: daily.id, timezone: "Europe/Berlin" })).toMatchObject({ name: "Morning", when: { cron: "0 9 * * 1-5", timezone: "Europe/Berlin" } });
    expect(await saved(t, { id: daily.id, repeat: "0 8 * * *" })).toMatchObject({ say: "Sum up my pull requests", when: { cron: "0 8 * * *", timezone: "Europe/Berlin" } });
    expect(await saved(t, { id: daily.id, enabled: false })).toMatchObject({ enabled: false, when: { cron: "0 8 * * *" } });
    expect(await saved(t, { id: reminder.id, name: "Dentist" }, { threadId: worker.id })).toMatchObject({ name: "Dentist", threadId: chat.id, when: reminder.when });
    expect(await saved(t, { id: reminder.id, repeat: "0 9 1 * *" }, { threadId: chat.id })).toMatchObject({ threadId: own(reminder.id), say: "Call the dentist" });
  } finally {
    await t.stop();
  }
});

test("a computer is named, and what cannot be understood is refused with the reason", async () => {
  const t = await startDaemon();
  try {
    const { core } = t.daemon;
    const server = addComputer(t, "Studio");
    const runOn = async (id: TriggerId) => (await t.rpc("triggers.list")).items.find((x: TriggerView) => x.id === id).runOn;
    const { id } = await saved(t, { say: "Back up", repeat: "0 3 * * *", computer: "studio" });
    expect(await runOn(id)).toEqual({ podId: server, only: true });
    expect((await call(t, "save", { id, only: false })).saved).toContain("on Studio if it is there");
    expect(await runOn(id)).toEqual({ podId: server, only: false });
    expect((await call(t, "save", { id, computer: "this" })).saved).toContain("only on test-pod");
    expect(await runOn(id)).toEqual({ podId: core.podId, only: true });
    await call(t, "save", { id, name: "Nightly" });
    expect(await runOn(id)).toEqual({ podId: core.podId, only: true });
    await call(t, "save", { id, computer: null });
    expect(await runOn(id)).toBeUndefined();
    await call(t, "save", { id, only: true });
    expect(await runOn(id)).toEqual({ podId: core.podId, only: true });

    // A reminder that leaves its chat keeps the chat's computer, unless another one is named.
    const chat = core.createThread({ title: "Plans" });
    for (const only of [true, false]) {
      core.setThreadPod(chat.id, server, only);
      const reminder = await saved(t, { say: "Look at the disk", once: `${soon()}T08:00` }, { threadId: chat.id });
      await call(t, "save", { id: reminder.id, repeat: "0 9 * * *" });
      expect(core.getTrigger(reminder.id)!.threadId).not.toBe(chat.id);
      expect(await runOn(reminder.id)).toEqual({ podId: server, only });
    }
    for (const [computer, there] of [["this", { podId: core.podId, only: true }], [null, undefined]] as const) {
      const reminder = await saved(t, { say: "Look at the disk", once: `${soon()}T08:00` }, { threadId: chat.id });
      await call(t, "save", { id: reminder.id, event: { topic: "helm.run.failed" }, computer });
      expect(await runOn(reminder.id)).toEqual(there);
    }

    const count = core.listTriggers().length;
    const refused = (input: object) => call(t, "save", input).then(() => "saved", (e: Error) => e.message);
    expect(await refused({ say: "x", repeat: "0 3 * * *", computer: "attic" })).toMatch(/No computer is called "attic".*Studio/);
    addComputer(t, "Studio");
    expect(await refused({ say: "x", repeat: "0 3 * * *", computer: "Studio" })).toContain("More than one computer");
    expect(await refused({ say: "x", repeat: "0 3 * * *", once: `${soon()}T08:00` })).toContain("one of repeat, once and event");
    expect(await refused({ say: "x", once: "tomorrow at 5" })).toContain("2027-01-02T17:00");
    for (const once of ["2099-02-30T10:00", "2099-02-30T10:00:00Z", "2099-02-20T10:00+99:00", "2099-02-20Z"]) expect(await refused({ say: "x", once })).toContain("is no time");
    expect(await refused({ say: "x", repeat: "0 3 * * *", timezone: "Mars/Base" })).toContain("no time zone");
    expect(await refused({ say: "x" })).toContain("Say when");
    expect(await refused({ repeat: "0 3 * * *" })).toContain("Say what");
    expect(await refused({ id: newId("trigger"), name: "Gone" })).toContain("There is no schedule");
    expect(core.listTriggers()).toHaveLength(count);
  } finally {
    await t.stop();
  }
});

test("the list names schedules, computers and the last turn, and a schedule can be run and deleted, but not by another one", async () => {
  const t = await startDaemon({ script: () => ({ text: "Done." }) });
  try {
    const { core } = t.daemon;
    core.noteTimezone("UTC");
    addComputer(t, "Studio");
    const chat = core.createThread({ title: "Plans" });
    const say = `Read the mail. ${"And more. ".repeat(40)}`;
    const { id, threadId } = await saved(t, { name: "Mail", say, repeat: "0 9 * * *" });
    const past = core.saveTrigger({ say: "Long ago", when: { kind: "once", at: "2020-01-01T09:00:00.000Z", timezone: "UTC" }, threadId: chat.id });

    const { runId, status } = await call(t, "run_now", { id });
    expect(status).toBe("started");
    expect(await t.daemon.runtime.waitForRun(runId)).toMatchObject({ status: "completed", threadId });

    const list = await call(t, "list");
    expect(list).toMatchObject({ timezone: "UTC", pastReminders: 1 });
    expect(list.schedules.map((s: { name: string }) => s.name).sort()).toEqual(["Mail", "Slack"]);
    const mail = list.schedules.find((s: { id: string }) => s.id === id);
    expect(mail).toMatchObject({ when: expect.stringContaining("on test-pod"), chat: expect.stringContaining(threadId), last: { status: "completed", on: "test-pod" } });
    expect(mail.say.length).toBe(200);
    expect(list.computers).toEqual(expect.arrayContaining([
      { id: core.podId, name: "test-pod", online: true, this: true }, expect.objectContaining({ name: "Studio" }),
    ]));
    expect((await call(t, "list", { id })).schedules).toMatchObject([{ say }]);
    expect((await call(t, "list", { past: true })).schedules.map((s: { id: string }) => s.id)).toContain(past.id);

    await expect(call(t, "run_now", { id }, { runId, threadId: threadId as ThreadId })).rejects.toThrow(/starts no other one/);
    expect(await call(t, "delete", { id })).toEqual({ deleted: "Mail" });
    await expect(call(t, "delete", { id })).rejects.toThrow(/no schedule/);
  } finally {
    await t.stop();
  }
});

test("a schedule does not start itself again through other chats, whatever comes back, and one the owner asks for does start", async () => {
  const t = await startDaemon();
  try {
    const { core, runtime, tools } = t.daemon;
    core.setRunPlacement(ANY);
    const { id, threadId } = await saved(t, { name: "Loop", say: "Hand this to a worker, and when it is done run the schedule again", repeat: "0 9 * * *" });
    const first = (run: AgentRun) => core.threads.getMessage(run.waiting![0]!)!.content;
    let handed = false;
    t.llm.setScript(() => {
      if (handed) return { text: "Done." };
      handed = true;
      return { toolCalls: [{ name: "helm_handoff", input: { title: "Work", brief: "Do the work" } }] };
    });
    /** Runs the schedule as the turn of `runId` would. */
    const again = (run: AgentRun) => tools.invoke("helm_schedule_run_now", { id }, { requester: OWNER, roleId: run.agentId, runId: run.id, threadId: run.threadId });
    const refused = async (run: AgentRun) => expect(await again(run)).toMatchObject({ status: "error", error: expect.stringContaining("starts no other one") });
    const runsOf = (thread: string) => core.runs.list({ threadId: thread }).items.toReversed();
    const ended = (thread: string, count: number) => until(() => runsOf(thread).filter((r) => r.status === "completed").length === count);

    const { runId } = await call(t, "run_now", { id });
    await ended(threadId, 2); // its own turn, and the one that reads the report
    const worker = core.listThreads().items.find((x) => x.handoff)!;
    const [own, report] = runsOf(threadId);
    const workerRun = runsOf(worker.id)[0]!;
    expect(own!.id).toBe(runId);
    expect(first(report!)).toContain(`(${worker.id}) finished.`);
    // The report message carries the worker's run id directly so lineage never parses prose.
    expect(core.threads.getMessage(report!.waiting![0]!)!.runId).toBe(workerRun.id);
    await refused(own!);
    await refused(workerRun);
    await refused(report!);

    // Another chat that it opened, one it writes to, and a result that only Helm passes on.
    const send = (thread: string, by: object, content: string) => core.sendToThread(thread, { content, delivery: "followup", ...by } as never).runId!;
    const person = { authorType: "owner", authorId: "owner" };
    const ctx = { requester: OWNER, roleId: own!.agentId, runId: own!.id, threadId };
    const opened = (await tools.invoke("helm_thread_create", { title: "Apart", brief: "Work apart" }, ctx) as { output: { runId: string } }).output;
    await refused(await runtime.waitForRun(opened.runId));
    const chat = core.createThread({ title: "Plans" });
    await refused(await runtime.waitForRun((await tools.invoke("helm_thread_send", { threadId: chat.id, content: "Go on" }, ctx) as { output: { runId: string } }).output.runId));
    await refused(await runtime.waitForRun(send(threadId, { authorType: "system", authorId: "t3-mcp-watcher" }, "T3 Code thread settled: **completed**.")));

    // The same lineage holds for startedByHelm: a helm.* event's worker report, opened chat and messaged chat all count.
    const onFail = await saved(t, { name: "On fail", say: "Investigate", event: { topic: "helm.run.failed" } });
    let helmHanded = false;
    t.llm.setScript(() => {
      if (helmHanded) return { text: "Done." };
      helmHanded = true;
      return { toolCalls: [{ name: "helm_handoff", input: { title: "Check", brief: "Inspect failure" } }] };
    });
    const helmRun = core.startOnce({
      threadId: onFail.threadId, key: eventKey(onFail.id, "run.failed:lineage"), triggerId: onFail.id, topic: "helm.run.failed", podId: core.podId,
      message: { content: "[helm run.failed] boom", authorType: "system", authorId: "helm", authorName: "Helm" },
    })!;
    await ended(onFail.threadId, 2);
    const helmWorkerThread = core.listThreads().items.find((x) => x.handoff?.originRunId === helmRun.id)!;
    const helmWorkerRun = runsOf(helmWorkerThread.id)[0]!;
    const helmReport = runsOf(onFail.threadId)[1]!;
    const helmCtx = { requester: OWNER, roleId: helmRun.agentId, runId: helmRun.id, threadId: onFail.threadId };
    const helmOpened = (await tools.invoke("helm_thread_create", { title: "Side", brief: "Look apart" }, helmCtx) as { output: { runId: string } }).output;
    await runtime.waitForRun(helmOpened.runId);
    const helmSent = (await tools.invoke("helm_thread_send", { threadId: chat.id, content: "Also check" }, helmCtx) as { output: { runId: string } }).output;
    await runtime.waitForRun(helmSent.runId);
    expect([helmRun.id, helmWorkerRun.id, helmReport.id, helmOpened.runId, helmSent.runId].map((id) => core.startedByHelm(id)))
      .toEqual([true, true, true, true, true]);

    // What the owner writes begins something new, also in these chats, and so does a worker he asked for.
    const count = core.runs.list({ triggerId: id }).items.length;
    const plain = await runtime.waitForRun(send(threadId, person, "Run it again"));
    const inChat = await runtime.waitForRun(send(chat.id, person, "Have a worker do it"));
    const ofOwner = core.createThread({ title: "For the owner", parentThreadId: chat.id, handoff: { originRunId: inChat.id, skill: "general", effort: "high" } });
    const its = await runtime.waitForRun(send(ofOwner.id, { ...person, runId: inChat.id }, "Do the work"));
    for (const run of [plain, inChat, its]) expect(await again(run)).toMatchObject({ status: "ok" });
    expect(core.runs.list({ triggerId: id }).items.length).toBe(count + 3);
  } finally {
    await t.stop();
  }
});

test("an automation that was scheduled is run by the agent, once, and not when the owner switched it off", async () => {
  const t = await startDaemon();
  try {
    const { core, runtime } = t.daemon;
    core.setRunPlacement(ANY);
    await t.rpc("automations.save", {
      manifest: { id: "pull-requests", name: "Pull requests", kind: "headless", triggers: [{ kind: "cron", expression: "0 9 * * *" }] },
      code: "export async function run(ctx) { return { open: 3 } }",
    });
    const { id, threadId, say, name } = await saved(t, { say: "Run the automation pull-requests and say how many are open", repeat: "0 9 * * *" });
    let answer = "";
    /** What the clock writes at a due time. */
    const due = async (at: string) => {
      t.llm.setScript((req, n) => {
        if (!n) return { toolCalls: [{ name: "helm_automation_run", input: { id: "pull-requests" } }] };
        answer = JSON.stringify(req.messages.at(-1));
        return { text: "3 are open." };
      });
      const run = core.startOnce({ threadId, key: `${id}@${at}`, message: { content: say, authorType: "system", authorId: id, authorName: name }, triggerId: id, dueAt: new Date().toISOString(), podId: core.podId })!;
      return runtime.waitForRun(run.id);
    };
    const runs = () => core.automationRuns.list({ automationId: "pull-requests" });
    expect(await due("a")).toMatchObject({ status: "completed", triggerId: id });
    expect(runs()).toMatchObject([{ status: "ok", triggerKind: "manual", resultJson: { open: 3 } }]);
    expect(answer).toContain("open");
    await t.rpc("automations.toggle", { id: "pull-requests", enabled: false });
    await due("b");
    expect(runs()).toHaveLength(1);
    expect(answer).toContain("switched off");
  } finally {
    await t.stop();
  }
});

test("the owner asking in Slack can run a schedule now, while what Helm itself posts to Slack never counts as the owner's", async () => {
  const postedTs = "1700000500.000100";
  const channel = "C0OPS1234";
  const fakeSlackFetch = (async (url: string, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path.endsWith("/chat.postMessage")) {
      const ch = init?.body instanceof FormData ? String(init.body.get("channel") ?? channel)
        : init?.body instanceof URLSearchParams ? init.body.get("channel") ?? channel
          : typeof init?.body === "string" && init.body.startsWith("{") ? JSON.parse(init.body).channel ?? channel
            : new URLSearchParams(String(init?.body ?? "")).get("channel") ?? channel;
      return Response.json({ ok: true, channel: ch, ts: postedTs });
    }
    return Response.json({ ok: true });
  }) as unknown as typeof fetch;

  const t = await startDaemon({
    script: () => ({ text: "Done." }),
    fetch: fakeSlackFetch,
    config: { slack: { ownerUserId: "UOWNER", botUserId: "UHELM", apiBaseUrl: "https://slack.test/api" } },
  });
  const peer = await startDaemon({
    script: () => ({ text: "Done." }),
    config: { slack: { ownerUserId: "UOWNER", botUserId: "UHELM" } },
  });
  try {
    const { core, runtime, tools, slack, slackSession } = t.daemon;
    core.setRunPlacement(ANY);
    const { id } = await saved(t, { name: "Morning", say: "Check mail", repeat: "0 9 * * *" });

    // Owner writes in Slack -> turn has SLACK_TRIGGER_ID, yet helm_schedule_run_now is allowed.
    slack.handleEnvelope({
      type: "event_callback",
      event: { type: "message", channel, user: "UOWNER", text: "run morning now", ts: "1700000100.000100" },
    });
    const ownerRun = core.runs.list({ triggerId: SLACK_TRIGGER_ID, limit: 1 }).items[0]!;
    await runtime.waitForRun(ownerRun.id);
    const ownerCall = await tools.invoke("helm_schedule_run_now", { id }, { requester: OWNER, roleId: ownerRun.agentId, runId: ownerRun.id, threadId: ownerRun.threadId });
    expect(ownerCall).toMatchObject({ status: "ok" });
    await runtime.waitForRun((ownerCall as { output: { runId: string } }).output.runId);

    // Teammate writes in Slack -> still refused.
    slack.handleEnvelope({
      type: "event_callback",
      event: { type: "message", channel, user: "UTEAM", text: "run morning now", ts: "1700000200.000100" },
    });
    const teamRun = core.runs.list({ triggerId: SLACK_TRIGGER_ID, limit: 1 }).items[0]!;
    expect(teamRun.id).not.toBe(ownerRun.id);
    await runtime.waitForRun(teamRun.id);
    const teamCall = await tools.invoke("helm_schedule_run_now", { id }, { requester: { type: "team_member", id: "UTEAM", name: "Team" }, roleId: teamRun.agentId, runId: teamRun.id, threadId: teamRun.threadId });
    expect(teamCall).toMatchObject({ status: "error", error: expect.stringContaining("starts no other one") });

    // Helm posts to Slack using the owner's browser session (no bot_id, user === ownerUserId when echoed back).
    slackSession.sync({
      cookieD: "xoxd-test-cookie-1234567890",
      workspaces: [{ teamId: "T0ACME01", name: "Acme", url: "https://acme.slack.com/", token: "xoxc-111111111111-222222222222-333333333333-abcdef0123456789" }],
    });
    const sent = await tools.invoke("slack_send", { target: channel, text: "Scheduled update: run morning" }, { requester: OWNER, roleId: ownerRun.agentId });
    expect(sent).toMatchObject({ status: "ok", output: { channel, ts: postedTs } });

    const slackTurnsBefore = core.runs.list({ triggerId: SLACK_TRIGGER_ID }).items.length;
    const echo = {
      type: "event_callback",
      event: { type: "message", channel, user: "UOWNER", text: "Scheduled update: run morning", ts: postedTs },
    };
    slack.handleEnvelope(echo);
    expect(core.runs.list({ triggerId: SLACK_TRIGGER_ID }).items).toHaveLength(slackTurnsBefore);

    // Syncing to a second computer carries the posted ref, so the peer also ignores the echoed message.
    peer.daemon.core.applyRemoteOps(core.exportOpsSince({}));
    peer.daemon.core.seedSlackTrigger();
    const peerBefore = peer.daemon.core.runs.list({ triggerId: SLACK_TRIGGER_ID }).items.length;
    peer.daemon.slack.handleEnvelope(echo);
    expect(peer.daemon.core.runs.list({ triggerId: SLACK_TRIGGER_ID }).items).toHaveLength(peerBefore);
  } finally {
    await peer.stop();
    await t.stop();
  }
});
