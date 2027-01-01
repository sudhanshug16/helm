import { afterAll, expect, test } from "bun:test";
import { dueKey } from "@helm/core";
import { newId, NOBODY, SLACK_TRIGGER_ID, type AgentRun, type PodId, type TriggerView } from "@helm/protocol";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";

afterAll(() => cleanupDirs());

const DAILY = { kind: "repeat", cron: "0 9 * * *", timezone: "UTC" };
const save = async (t: TestDaemon, input: object): Promise<TriggerView> => (await t.rpc("triggers.save", input)).item;

test("a schedule has a chat of its own, runs on request also when it is off, and its chat outlives it", async () => {
  const t = await startDaemon({ script: () => ({ text: "Done." }) });
  try {
    const made = await save(t, { name: "Morning", when: DAILY, say: "Look at the pull requests" });
    expect(made).toMatchObject({ name: "Morning", enabled: true, threadId: `thr_${made.id.slice(4)}`, homePodId: t.daemon.core.podId, inWords: "Every day at 9:00 (UTC)", next: expect.stringMatching(/T09:00:00.000Z$/) });
    expect(t.daemon.core.getThread(made.threadId)).toMatchObject({ title: "Morning", kind: "side_chat" });
    // Without a name its chat is called like it.
    const unnamed = await save(t, { when: DAILY, say: "Read the mail\nand sort it" });
    expect([unnamed.name, t.daemon.core.getThread(unnamed.threadId)?.title]).toEqual(["Read the mail", "Read the mail"]);

    await save(t, { id: made.id, enabled: false });
    t.daemon.core.archiveThread(made.threadId);
    const { threadId, runId } = await t.rpc("triggers.runNow", { id: made.id });
    expect(await t.daemon.runtime.waitForRun(runId)).toMatchObject({ status: "completed", threadId: made.threadId, triggerId: made.id });
    expect(t.daemon.core.runs.require(runId).dueAt).toBeUndefined();
    expect(t.daemon.core.listThreadMessages(threadId).items.map((m) => [m.authorType, m.content])).toEqual([["agent", "Done."], ["system", "Look at the pull requests"]]);
    const { items } = await t.rpc("triggers.list");
    expect(items.map((item: TriggerView) => item.name)).toEqual(["Read the mail", "Morning"]); // By next time, then those without one.
    expect(items[1]).toMatchObject({ enabled: false, lastRun: { id: runId, status: "completed" } });
    expect((await t.rpc("runs.list", { triggerId: made.id })).items.map((run: { id: string }) => run.id)).toEqual([runId]);

    expect(await t.rpc("triggers.delete", { id: made.id })).toEqual({ ok: true });
    expect((await t.rpc("triggers.list")).items).toHaveLength(1);
    expect(t.daemon.core.getThread(made.threadId)).toBeDefined();
  } finally {
    await t.stop();
  }
});

test("a computer for a schedule is a computer for its own chat, never for the chat it was made in", async () => {
  const t = await startDaemon();
  try {
    const { core } = t.daemon;
    const server = newId("pod") as PodId;
    const chat = core.createThread({ title: "Plans" });
    const made = await save(t, { when: DAILY, say: "Remind me", threadId: chat.id });
    expect(made.threadId).toBe(chat.id);
    expect((await save(t, { id: made.id, runOn: null })).threadId).toBe(chat.id); // as it is
    const moved = await save(t, { id: made.id, runOn: { podId: server, only: true } });
    expect(moved).toMatchObject({ threadId: `thr_${made.id.slice(4)}`, runOn: { podId: server, only: true }, say: "Remind me" });
    expect(core.getThread(chat.id)?.pinnedPodId).toBeUndefined();
    expect((await save(t, { id: made.id, runOn: { podId: server, only: false } })).runOn).toEqual({ podId: server, only: false });
    expect((await save(t, { id: made.id, runOn: null })).runOn).toBeUndefined();
    // Slack's chat is Helm's main chat, which stays where it is (seeded once Slack is connected).
    core.seedSlackTrigger({ force: true });
    const slack = await save(t, { id: SLACK_TRIGGER_ID, runOn: { podId: server, only: true } });
    expect(slack.threadId).not.toBe(core.ensureRoleMainThread().id);
    expect(core.ensureRoleMainThread().pinnedPodId).toBeUndefined();
  } finally {
    await t.stop();
  }
});

test("what cannot be done is refused, and leaves no chat behind", async () => {
  const t = await startDaemon();
  try {
    const chats = () => t.daemon.core.listThreads().items.length;
    const before = chats();
    for (const input of [{ say: "Hi" }, { when: DAILY }, { when: DAILY, say: " " }, { id: newId("trigger"), name: "Gone" }, { when: { ...DAILY, cron: "* * * * *" }, say: "Hi" }]) await expect(save(t, input)).rejects.toThrow();
    await expect(save(t, { when: { kind: "once", at: "2026-01-01T09:00:00Z", timezone: "UTC" }, say: "Hi" })).rejects.toThrow("This time is over already.");
    expect(chats()).toBe(before);
    t.daemon.core.seedSlackTrigger({ force: true });
    await expect(t.rpc("triggers.runNow", { id: SLACK_TRIGGER_ID })).rejects.toThrow(/without an event/);
    await expect(t.rpc("triggers.delete", { id: newId("trigger") })).rejects.toThrow(/not_found/);
  } finally {
    await t.stop();
  }
});

test("triggers.draft parses plain words into a validated schedule draft through AgentRuntime", async () => {
  const t = await startDaemon({
    script: () => ({
      text: JSON.stringify({
        name: "Friday task summary",
        say: "Summarize completed tasks from this week.",
        kind: "repeat",
        cron: "0 16 * * 5",
        timezone: "UTC",
      }),
    }),
  });
  try {
    const { draft } = await t.rpc("triggers.draft", { prompt: "Every Friday at 4pm summarize completed tasks", timezone: "UTC" });
    expect(draft).toMatchObject({
      name: "Friday task summary",
      say: "Summarize completed tasks from this week.",
      when: { kind: "repeat", cron: "0 16 * * 5", timezone: "UTC" },
      inWords: "Fridays at 16:00 (UTC)",
    });
    // Nothing saved yet until confirmed by the user.
    expect((await t.rpc("triggers.list")).items).toEqual([]);
  } finally {
    await t.stop();
  }
});

test("a reminder is done at its time, by this computer without a Hub, and its agent answers in the chat where it was asked", async () => {
  const t = await startDaemon({ script: () => ({ text: "Call the bank now." }) });
  try {
    const { core, runtime, triggers } = t.daemon;
    triggers.start();
    const chat = core.createThread({ title: "Bank" });
    const started = Promise.withResolvers<AgentRun>();
    core.subscribe((e) => { if (e.type === "run.started") started.resolve(e.run); });
    const at = new Date(Date.now() + 2_000).toISOString();
    const made = await save(t, { when: { kind: "once", at, timezone: "Asia/Kolkata" }, say: "Remind me to call the bank", threadId: chat.id });
    expect(made.next).toBe(at);
    const run = await started.promise;
    expect(run).toMatchObject({ triggerId: made.id, threadId: chat.id, dueAt: at, podId: core.podId });
    expect(await runtime.waitForRun(run.id)).toMatchObject({ status: "completed" });
    expect(core.listThreadMessages(chat.id).items.map((m) => m.content)).toEqual(["Call the bank now.", "Remind me to call the bank"]);
    expect((await t.rpc("triggers.list")).items.find((item: TriggerView) => item.id === made.id)).toMatchObject({ lastRun: { id: run.id } });
    expect(core.runs.list({ triggerId: made.id }).items).toHaveLength(1);
  } finally {
    await t.stop();
  }
});

test("who decides: this computer without a Hub, and nobody while one that is set up does not answer", async () => {
  const t = await startDaemon({ fetch: (async () => { throw new Error("no network"); }) as unknown as typeof fetch, env: { HUB_KEY: "hk_test" } });
  try {
    const { desk, hubClient, core } = t.daemon;
    expect([desk.hubSetUp(), await desk.decides(), await desk.sync(), desk.leads()]).toEqual([false, "home", false, true]);
    await hubClient.configure({ url: "https://hub.test", apiKeyRef: "env:HUB_KEY", enabled: true });
    expect([desk.hubSetUp(), await desk.decides()]).toEqual([true, "wait"]);
    await hubClient.configure({ syncData: false });
    expect([desk.hubSetUp(), await desk.decides()]).toEqual([false, "home"]);
    await t.rpc("run.dispatch", { content: "Hi", from: "phone", timezone: "Asia/Kolkata" });
    expect(core.ownerTimezone()).toBe("Asia/Kolkata");
  } finally {
    await t.stop();
  }
});

test("a reminder that is over can still be renamed when its time is unchanged, but not switched back on", async () => {
  const t = await startDaemon();
  try {
    const { core, triggers } = t.daemon;
    const chat = core.createThread({ title: "Past" });
    const past = core.saveTrigger({
      name: "Old reminder", say: "Check", threadId: chat.id,
      when: { kind: "once", at: "2020-01-01T09:00:00.000Z", timezone: "UTC" },
    });
    const renamed = triggers.save({ id: past.id, name: "Renamed reminder", when: past.when });
    expect(renamed.name).toBe("Renamed reminder");
    // Changing to another past time, or switching a disabled past reminder back on, is still refused.
    expect(() => triggers.save({ id: past.id, when: { kind: "once", at: "2020-01-02T09:00:00.000Z", timezone: "UTC" } })).toThrow(/over/);
    triggers.save({ id: past.id, enabled: false, when: past.when });
    expect(() => triggers.save({ id: past.id, enabled: true, when: past.when })).toThrow(/over/);
  } finally {
    await t.stop();
  }
});

test("a claimed schedule turn keeps only its own waiting messages, not prior skipped turns or system notes", async () => {
  const t = await startDaemon({ script: () => ({ text: "Done." }) });
  try {
    const { core, runtime } = t.daemon;
    const made = await save(t, { name: "Check", when: { kind: "repeat", cron: "*/10 * * * *", timezone: "UTC" }, say: "Run check" });
    const missed = core.startOnce({
      threadId: made.threadId, key: dueKey(made.id, new Date("2027-01-04T09:00:00.000Z")), triggerId: made.id,
      dueAt: "2027-01-04T09:00:00.000Z", podId: NOBODY,
      message: { content: "Run check", authorType: "system", authorId: made.id, authorName: made.name },
    })!;
    core.skipRun(missed.id, { error: "Missed: no computer could do it in time." });
    for (let i = 0; i < 60; i++) {
      core.replyToThread(made.threadId, { authorType: "system", authorId: "pad", authorName: "System", content: `note ${i}` });
    }
    const nowDue = new Date(Date.parse(made.since) + 1_000);
    const current = core.startOnce({
      threadId: made.threadId, key: dueKey(made.id, nowDue), triggerId: made.id,
      dueAt: nowDue.toISOString(), podId: NOBODY,
      message: { content: "Run check", authorType: "system", authorId: made.id, authorName: made.name },
    })!;
    const ownWaiting = [...current.waiting!];
    core.moveRun(current.id, { podId: core.podId, epoch: 3 });
    const done = await runtime.waitForRun(current.id);
    expect(done).toMatchObject({ status: "completed", waiting: ownWaiting });
  } finally {
    await t.stop();
  }
});
