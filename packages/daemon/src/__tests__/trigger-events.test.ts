import { afterEach, describe, expect, test } from "bun:test";
import { HelmCore } from "@helm/core";
import { helmAgentTemplate, newId, NOBODY, SLACK_MENTIONS_TRIGGER_ID, SLACK_TRIGGER_ID, type PodId, type Trigger } from "@helm/protocol";
import { seedConnector } from "../events/connectors/config";
import { GithubConnector } from "../events/connectors/github";
import { SlackConnector } from "../events/connectors/slack";
import { InternalEvents } from "../events/internal-events";
import { HubEventRouter } from "../hub/event-router";
import { GithubPrWatcher } from "../integrations/github-pr-watcher";
import { SecretStore } from "../secrets";
import type { Desk } from "../triggers/desk";
import { TriggerEvents, type TriggerEvent } from "../triggers/events";
import { silentLogger } from "../util/log";

const open: { close(): void }[] = [];
afterEach(() => { for (const it of open.splice(0)) it.close(); });

let now = Date.parse("2026-12-08T10:00:00.000Z");
const at = (ms = 0) => new Date(now + ms).toISOString();

/** Computers of one owner who know the same chats. Without `hub` there is none. */
function pods(count: number, { hub = true } = {}) {
  const made = Array.from({ length: count }, () => newId("pod")).sort().map((podId) => {
    const core = new HelmCore({ podId, clock: () => new Date(now), podOfflineAfterMs: 10_000 });
    const desk: Desk = { hubSetUp: () => hub, decides: async () => (hub ? "hub" : "home"), leads: () => true, sync: async () => true };
    const events = new TriggerEvents({ core, desk, logger: silentLogger });
    return { core, desk, events };
  });
  const [first, ...others] = made as [typeof made[number], ...typeof made];
  first.core.upsertRole({ role: helmAgentTemplate() });
  sync(made);
  open.push(...made.map(({ core }) => core));
  return { first, others, made };
}
function sync(made: { core: HelmCore }[]) {
  for (let round = 0; round < 2; round++) for (const a of made) for (const b of made) if (a !== b) a.core.pullFrom(b.core);
}
const on = (core: HelmCore, topic: string, about: string[] = [], extra: Partial<Trigger> = {}): Trigger => core.saveTrigger({
  name: topic, say: "Look at it", when: { kind: "event", topic, about }, threadId: core.createThread({ title: topic }).id, ...extra,
});
const event = (key: string, extra: Partial<TriggerEvent> = {}): TriggerEvent => ({
  key, topic: "github.pull_request.opened", about: "acme/app", at: at(), author: { type: "team_member", id: "alice", name: "alice" }, text: `[github acme/app] ${key}`, ...extra,
});
const turns = (core: HelmCore, trigger: Pick<Trigger, "id">) => core.runs.list({ triggerId: trigger.id, limit: 200 }).items;
const said = (core: HelmCore, trigger: Pick<Trigger, "threadId">) => core.threads.transcript(trigger.threadId).map((m) => m.content);

describe("one way in for events", () => {
  test("starts every trigger that waits for it, and nothing is stored for the others", () => {
    const { first: { core, events } } = pods(1);
    const [all, acme, other, off] = [on(core, "github.**"), on(core, "github.pull_request.*", ["acme/*"]), on(core, "github.**", ["other/*"]), on(core, "github.**", [], { enabled: false })];
    expect(events.offer(event("one"))).toHaveLength(2);
    expect([all, acme, other, off].map((trigger) => turns(core, trigger).length)).toEqual([1, 1, 0, 0]);
    expect(turns(core, all)[0]).toMatchObject({ podId: NOBODY, epoch: 1, status: "queued", topic: "github.pull_request.opened", threadId: all.threadId });
    expect(turns(core, all)[0]!.dueAt).toBeUndefined();
    expect(core.threads.transcript(all.threadId)).toMatchObject([{ authorType: "team_member", authorId: "alice", content: "[github acme/app] one" }]);
    const ops = core.oplog.count();
    expect(events.offer(event("two", { topic: "linear.issue" }))).toEqual([]);
    expect(core.oplog.count()).toBe(ops);
  });

  test("the same event offered again, and with another time, here and on a computer that has not synced, is one turn", () => {
    const { first, others: [second], made } = pods(2);
    const trigger = on(first.core, "github.**");
    sync(made);
    for (const { events } of [first, second!]) for (const ms of [0, 5_000]) events.offer(event("one", { at: at(ms) }));
    now += 1_000;
    sync(made);
    for (const { core } of made) expect([turns(core, trigger).length, said(core, trigger)]).toEqual([1, ["[github acme/app] one"]]);
    expect(first.events.offer(event("one"))).toEqual([]);
  });

  test("what happened before the trigger was made or switched on does not count", () => {
    const { first: { core, events } } = pods(1);
    const trigger = on(core, "github.**");
    expect(events.offer(event("old", { at: at(-1) }))).toEqual([]);
    expect(events.offer(event("new"))).toHaveLength(1);
    core.saveTrigger({ id: trigger.id, enabled: false });
    now += 60_000;
    expect(events.offer(event("off"))).toEqual([]);
    core.saveTrigger({ id: trigger.id, enabled: true });
    expect(events.offer(event("meanwhile", { at: at(-30_000) }))).toEqual([]);
  });

  test("S19: what is told late says when it was", () => {
    const { first: { core, events } } = pods(1);
    const trigger = on(core, "github.**");
    core.noteTimezone("Europe/Berlin");
    const happened = new Date("2027-01-01T20:05:00.000Z");
    now = happened.getTime() + 5 * 60_000;
    events.offer(event("soon", { at: happened.toISOString() }));
    now = happened.getTime() + 3 * 24 * 3_600_000;
    events.offer(event("late", { at: happened.toISOString() }));
    const [soon, late] = said(core, trigger);
    expect(soon).toBe("[github acme/app] soon");
    expect(late).toMatch(/^\[github acme\/app\] late\n\n\(From Friday,? 1 January 2027.* 21:05, Europe\/Berlin\.\)$/);
  });

  test("without a Hub the chat's computer does it", () => {
    const { first: { core, events } } = pods(1, { hub: false });
    const here = on(core, "github.**"), there = on(core, "github.**"), other = newId("pod");
    core.setThreadPod(there.threadId, other);
    events.offer(event("one"));
    expect([turns(core, here)[0]!.podId, turns(core, there)[0]!.podId]).toEqual([core.podId, other]);
  });

  test("a trigger that fails does not stop the others, and the event is not taken for done", () => {
    const { first: { core, events } } = pods(1);
    const [one, two] = [on(core, "github.**"), on(core, "github.**")].sort((a, b) => a.id.localeCompare(b.id)) as [Trigger, Trigger];
    const start = core.startOnce.bind(core);
    core.startOnce = (input) => {
      if (input.triggerId === one.id) throw new Error("disk full");
      return start(input);
    };
    expect(() => events.offer(event("one"))).toThrow("disk full");
    expect([turns(core, one).length, turns(core, two).length]).toEqual([0, 1]);
    core.startOnce = start;
    expect(events.offer(event("one"))).toHaveLength(1);
    expect([turns(core, one).length, turns(core, two).length]).toEqual([1, 1]);
  });

  test("S16: 40 events in a moment wait as 40 turns of one trigger, in order, while another one starts too", () => {
    const { first: { core, events } } = pods(1);
    const [busy, quiet] = [on(core, "github.**"), on(core, "linear.**")];
    for (let n = 0; n < 40; n++) { events.offer(event(`e${n}`)); now += 1; }
    events.offer(event("l1", { topic: "linear.issue" }));
    expect(said(core, busy)).toEqual(Array.from({ length: 40 }, (_, n) => `[github acme/app] e${n}`));
    expect([turns(core, busy).length, turns(core, quiet).length]).toEqual([40, 1]);
  });

  test("a linked chat is told once, without a trigger, and a trigger in that chat does not say it again", () => {
    const { first, others: [second], made } = pods(2);
    const { core, events } = first;
    const trigger = on(core, "github.**");
    const { link } = core.attachThreadLink({ threadId: trigger.threadId, kind: "github_pr", externalId: "acme/app#1" });
    sync(made);
    expect(events.told(link, "one")).toBe(false);
    const run = core.runs.get(events.tell(link, event("one"))!)!;
    expect([run.topic, run.triggerId, run.podId]).toEqual(["github.pull_request.opened", undefined, NOBODY]);
    expect(core.stillWanted(run)).toBe(true);
    expect(events.offer(event("one"), new Set([trigger.threadId]))).toEqual([]);
    expect([events.tell(link, event("one")), events.told(link, "one")]).toEqual([undefined, true]);
    // Only the message, when nobody shall wake up.
    expect(events.tell(link, event("two"), false)).toBeUndefined();
    second!.events.tell(link, event("one"));
    sync(made);
    for (const { core } of made) expect([said(core, trigger).length, core.listRuns({ threadId: trigger.threadId }).items.length]).toEqual([2, 1]);
  });
});

describe("Slack", () => {
  function slack(pod: ReturnType<typeof pods>["first"], Socket?: unknown) {
    const secrets = new SecretStore(undefined, { TOKEN: "xapp-test" });
    seedConnector(pod.core, "slack", { appToken: "env:TOKEN", botUserId: "UHELM", ownerUserId: "UOWNER" });
    return new SlackConnector({
      core: pod.core, secrets, leads: () => true, events: pod.events, logger: silentLogger, WebSocketImpl: Socket as typeof WebSocket,
      fetch: (async () => Response.json({ ok: true, url: "wss://slack.test" })) as unknown as typeof fetch,
    });
  }
  let count = 0;
  const post = (channel: string, text: string, extra: Record<string, unknown> = {}) => ({
    type: "event_callback", event: { type: "message", channel, user: "UTEAM", text, ts: `${Math.floor(now / 1000) + 1}.${String(++count).padStart(6, "0")}`, ...extra },
  });

  test("S15: an event is confirmed only once it is stored, and one that Slack sends again starts no second turn", async () => {
    const { first } = pods(1, { hub: false });
    first.core.seedSlackTrigger();
    const sockets: { onmessage?: (e: { data: string }) => void; sent: string[]; send(s: string): void; close(): void }[] = [];
    class Socket {
      sent: string[] = [];
      constructor() { sockets.push(this); }
      send(data: string) { this.sent.push(JSON.parse(data).envelope_id); }
      close() {}
    }
    const connector = slack(first, Socket);
    await connector.startSocketMode();
    const [socket] = sockets;
    const receive = (envelope_id: string, payload: unknown) => socket!.onmessage!({ data: JSON.stringify({ envelope_id, type: "events_api", payload }) });
    const message = post("C1", "hello");
    const start = first.core.startOnce.bind(first.core);
    first.core.startOnce = () => { throw new Error("disk full"); };
    receive("e1", message);
    expect([socket!.sent, turns(first.core, { id: SLACK_TRIGGER_ID }).length]).toEqual([[], 0]);
    first.core.startOnce = start;
    receive("e2", message);
    receive("e3", message);
    expect(socket!.sent).toEqual(["e2", "e3"]);
    expect(turns(first.core, { id: SLACK_TRIGGER_ID })).toMatchObject([{ podId: first.core.podId, topic: "slack.message", status: "queued" }]);
    connector.stop();
  });

  test("S18: one channel only when @helm is named, and the rest of it is left alone; all others wake Helm", () => {
    const { first } = pods(1);
    const { core } = first, role = core.getDefaultRoleId()!;
    for (const [name, matchPattern, action] of [["quiet", "C-QUIET:**", "ignore"], ["named", "C-QUIET:*@helm*", "wake_role"], ["all", "**", "wake_role"]] as const) {
      const id = newId("rule");
      core.oplog.commit("event_routing_rules", id, "upsert", {
        id, name, enabled: true, source: "slack", match_pattern: matchPattern,
        target_role_id: role, action, project_id: null, priority: 0, deleted_at: null,
      });
    }
    core.seedSlackTrigger();
    const connector = slack(first);
    const mention = post("C-QUIET", "<@UHELM> please look");
    for (const message of [post("C-QUIET", "lunch?"), post("C-QUIET", "write to bob@helm.example"), mention, { ...mention, event: { ...mention.event, type: "app_mention" } }, post("C-OTHER", "is it down?")]) { connector.handleEnvelope(message); now += 1; }
    const main = core.ensureRoleMainThread();
    expect(core.threads.transcript(main.id).map((m) => m.content.split("\n")[0])).toEqual(["[slack C-QUIET] @helm please look", "[slack C-OTHER] is it down?"]);
    expect([turns(core, { id: SLACK_TRIGGER_ID }).length, turns(core, { id: SLACK_MENTIONS_TRIGGER_ID }).length]).toEqual([1, 1]);
  });

  test("a chat that is linked to the Slack thread answers, and Helm's main chat does not; the owner is known by his id", () => {
    const { first } = pods(1);
    const { core } = first;
    core.seedSlackTrigger();
    const connector = slack(first), chat = core.createThread({ title: "Escalation" }), log = on(core, "slack.*");
    core.attachThreadLink({ threadId: chat.id, kind: "slack_thread", externalId: "C1:100.000100" });
    connector.handleEnvelope(post("C1", "it works", { thread_ts: "100.000100", user: "UOWNER", user_profile: { display_name: "", real_name: "Kim" } }));
    expect(core.threads.transcript(chat.id)).toMatchObject([{ authorType: "owner", authorName: "Kim", content: "[slack C1] it works\n\n(Slack C1, thread_ts 100.000100; reply with slack_post_message)" }]);
    expect([turns(core, { id: SLACK_TRIGGER_ID }).length, turns(core, log).length]).toEqual([0, 1]);
  });

  /** Every turn there is for it, on the computer that gets the event after the first one died. */
  const started = (core: HelmCore) => core.listRuns({ limit: 200 }).items.map((run) => run.threadId);

  test("S17: who answers stays the one who got it first: Helm's main chat, also when a chat is linked before the event comes again", () => {
    for (const when of ["after the event", "before it, and heard of late", "again"]) {
      const { first, others: [second], made } = pods(2);
      first.core.seedSlackTrigger();
      const link = { kind: "slack_thread", externalId: "C1:100.000100" };
      const side = second!.core.createThread({ title: "Side" });
      if (when === "again") second!.core.removeThreadLink(second!.core.attachThreadLink({ threadId: side.id, ...link }).link.id);
      sync(made);
      now += 1_000;
      if (when.startsWith("before")) second!.core.attachThreadLink({ threadId: side.id, ...link });
      now += 1_000;
      const message = post("C1", "@helm is it down?", { thread_ts: "100.000100" }), received = at();
      slack(first).handleEnvelope(message, received);
      const main = first.core.ensureRoleMainThread().id;
      expect(started(first.core)).toEqual([main]);
      now += 40_000;
      if (!when.startsWith("before")) second!.core.attachThreadLink({ threadId: side.id, ...link });
      sync(made);
      now += 10_000;
      // From the Hub with the time it came there, and from the socket, which knows none.
      slack(second!).handleEnvelope(message, received);
      slack(second!).handleEnvelope(message);
      sync(made);
      for (const { core } of made) expect([when, started(core)]).toEqual([when, [main]]);
      // What comes from now on is for the linked chat.
      slack(second!).handleEnvelope(post("C1", "and now?", { thread_ts: "100.000100" }));
      expect(started(second!.core).sort()).toEqual([main, side.id].sort());
    }
  });

  test("S17: who answers stays the one who got it first: the linked chat, also when it is put away or unlinked before the event comes again", () => {
    for (const gone of ["archived", "unlinked", "not watched", "another chat linked"]) {
      const { first, others: [second], made } = pods(2);
      const { core } = first;
      core.seedSlackTrigger();
      const chat = core.createThread({ title: "Escalation" }), own = on(core, "slack.*", [], { threadId: chat.id }), link = { kind: "slack_thread", externalId: "C1:100.000100" };
      const { id } = core.attachThreadLink({ threadId: chat.id, ...link }).link;
      now += 1_000;
      const message = post("C1", "it is down", { thread_ts: "100.000100" }), received = at();
      slack(first).handleEnvelope(message, received);
      expect(started(core)).toEqual([chat.id]);
      now += 1_000;
      if (gone === "archived") core.archiveThread(chat.id);
      else if (gone === "not watched") core.updateThreadLink(id, { watchEnabled: false });
      else core.removeThreadLink(id);
      if (gone.startsWith("another")) core.attachThreadLink({ threadId: core.createThread({ title: "Other" }).id, ...link });
      sync(made);
      slack(second!).handleEnvelope(message, received);
      expect([gone, started(second!.core), turns(second!.core, own).length]).toEqual([gone, [chat.id], 0]);
      expect([gone, second!.core.getThread(chat.id)!.status]).toEqual([gone, gone === "archived" ? "archived" : "active"]);
    }
  });

  test("S17: when only the message of a turn came over, the next computer writes its turn, and no other", () => {
    const { first, others: [second], made } = pods(2);
    const { core } = first;
    core.seedSlackTrigger();
    sync(made);
    const message = post("C1", "is it down?", { thread_ts: "100.000100" }), received = at();
    slack(first).handleEnvelope(message, received);
    const { threadId, id, content } = core.threads.transcript(core.ensureRoleMainThread().id)[0]!;
    second!.core.replyToThread(threadId, { id, content, authorType: "team_member", authorId: "UTEAM", authorName: "UTEAM" });
    second!.core.attachThreadLink({ threadId: second!.core.createThread({ title: "Side" }).id, kind: "slack_thread", externalId: "C1:100.000100" });
    slack(second!).handleEnvelope(message, received);
    expect(started(second!.core)).toEqual([threadId]);
  });
});

describe("S17: a chat with a link and a trigger of its own has an event once, also when it comes again and one of the two is gone or new", () => {
  const github = (pod: ReturnType<typeof pods>["first"]) => {
    const prs = new GithubPrWatcher({ core: pod.core, chats: pod.events, secrets: new SecretStore(undefined, {}), leads: () => true, logger: silentLogger });
    return new GithubConnector({ core: pod.core, events: pod.events, prs, logger: silentLogger });
  };
  const none = { handleEvent: () => { throw new Error("not this one"); }, handleEnvelope: () => { throw new Error("not this one"); } };
  const sources = {
    "a pull request": {
      kind: "github_pr", externalId: "acme/app#7", topic: "github.**",
      hear: (pod: ReturnType<typeof pods>["first"], receivedAt: string) => github(pod).handleEvent({
        name: "issue_comment", topic: "github.issue_comment.created", delivery: "d1", receivedAt,
        payload: { action: "created", repository: { full_name: "acme/app" }, sender: { login: "alice" }, issue: { number: 7, pull_request: {} }, comment: { id: 1, body: "Look", user: { login: "alice" } } },
      }),
    },
    "another webhook": {
      kind: "linear_issue", externalId: "ENG-7", topic: "webhook.**",
      hear: ({ events }: ReturnType<typeof pods>["first"], receivedAt: string) => new HubEventRouter({ events, github: none, slack: none }).handleEvent({
        id: "hev_1", webhookId: "hwh_1", topic: "webhook.linear", payload: { summary: "Look" }, receivedAt, dedupeKey: "one",
        headers: { "x-helm-webhook-kind": "generic", "x-helm-webhook-name": "Linear", "x-helm-link-kind": "linear_issue", "x-helm-external-id": "ENG-7" },
      } as never),
    },
  };
  for (const [name, { kind, externalId, topic, hear }] of Object.entries(sources)) {
    for (const first of ["link", "trigger"] as const) test(`${name}: the ${first} was first`, () => {
      const { first: a, others: [b], made } = pods(2);
      const chat = a.core.createThread({ title: "Work" }), own = on(a.core, topic, [], { threadId: chat.id }), elsewhere = on(a.core, topic);
      const link = () => b!.core.attachThreadLink({ threadId: chat.id, kind, externalId }).link;
      sync(made);
      const early = link();
      if (first === "link") sync(made);
      now += 1_000;
      const received = at();
      hear(a, received);
      sync(made);
      const before = a.core.listRuns({ threadId: chat.id }).items;
      expect([before.length, turns(a.core, own).length]).toEqual([1, first === "link" ? 0 : 1]);
      now += 1_000;
      if (first === "link") b!.core.removeThreadLink(early.id);
      hear(b!, received);
      sync(made);
      for (const { core } of made) {
        expect(core.listRuns({ threadId: chat.id }).items.map((run) => run.id)).toEqual([before[0]!.id]);
        expect(turns(core, elsewhere)).toHaveLength(1);
      }
    });
  }
});

describe("what happens in Helm itself", () => {
  function lifecycle(pod: ReturnType<typeof pods>["first"]) {
    const events = new InternalEvents({ core: pod.core, events: pod.events, logger: silentLogger, leads: () => pod.desk.leads() });
    open.unshift({ close: () => events.stop() });
    events.start(false);
    return events;
  }
  const fail = (core: HelmCore, threadId = core.createThread({ title: "Work" }).id) => {
    const run = core.startRun({ agentId: core.getDefaultRoleId()!, threadId, targetPodId: core.podId });
    core.updateRunStatus(run.id, "failed", { error: "no credentials" });
    return run;
  };
  /** The Hub gives the turn to this computer, which fails at it. */
  const failAt = (core: HelmCore, trigger: Trigger) => {
    const [run] = turns(core, trigger).filter((r) => r.podId === NOBODY);
    core.moveRun(run!.id, { podId: core.podId, epoch: 3 });
    core.updateRunStatus(run!.id, "failed", { error: "sign in again" });
  };

  test("a failed turn and a task are told by the computer where it happened, a background agent's failure and other changes by nobody", () => {
    const { first, others: [second], made } = pods(2);
    const { core } = first;
    const trigger = on(core, "helm.**"), project = core.createProject({ name: "Shop" });
    sync(made);
    for (const pod of made) lifecycle(pod);
    const run = fail(core);
    const task = core.createTask({ title: "Pay", projectId: project.id, status: "working" });
    core.updateTask(task.id, { status: "blocked" });
    core.updateTask(task.id, { title: "Pay now" });
    core.moveTaskStatus(task.id, "in_review");
    const hidden = core.createThread({ roleId: core.getDefaultRoleId()!, kind: "system_internal", title: "x" });
    fail(core, hidden.id);
    sync(made);
    for (const { core } of [first, second!]) {
      expect(said(core, trigger).sort()).toEqual([
        `[helm run.failed] A turn in "Work" (${run.threadId}, ${run.id}) failed: no credentials`,
        "[helm task.blocked] T-1 Pay -> blocked", "[helm task.in_review] T-1 Pay now -> in_review",
      ]);
      expect(turns(core, trigger).map((r) => r.topic).sort()).toEqual(["helm.run.failed", "helm.task.blocked", "helm.task.in_review"]);
    }
    const only = on(core, "helm.task.*", ["shop"]);
    core.moveTaskStatus(task.id, "blocked");
    expect(turns(core, only)).toHaveLength(1);
  });

  test("an overdue task is told once a day, by the computer that leads", () => {
    const { first } = pods(1);
    const { core, desk } = first, trigger = on(core, "helm.task.overdue"), events = lifecycle(first);
    core.createTask({ title: "Invoice", dueAt: at(-1_000) });
    core.createTask({ title: "Later", dueAt: at(40 * 3_600_000) });
    desk.leads = () => false;
    events.checkOverdue();
    expect(turns(core, trigger)).toEqual([]);
    desk.leads = () => true;
    events.checkOverdue();
    now += 5 * 60_000;
    events.checkOverdue();
    expect(said(core, trigger)).toEqual(["[helm task.overdue] T-1 Invoice is overdue"]);
    now += 24 * 3_600_000;
    events.checkOverdue();
    expect(said(core, trigger)).toHaveLength(2);
  });

  test("a computer that is away for a minute is told, and one that is back before is not", () => {
    const { first } = pods(1);
    const { core } = first, trigger = on(core, "helm.computer.offline"), events = lifecycle(first);
    const peer = { id: newId("pod") as PodId, name: "studio", baseUrl: "http://studio:4242", capabilities: { os: "linux", arch: "x64" } as const };
    const pass = (ms: number) => { now += ms; events.checkPeers(); };
    core.registerPod(peer);
    pass(11_000);
    pass(30_000);
    core.registerPod(peer);
    pass(40_000);
    expect(turns(core, trigger)).toEqual([]);
    core.registerPod(peer);
    pass(11_000);
    pass(61_000);
    pass(61_000);
    expect(said(core, trigger)).toEqual(["[helm computer.offline] studio went offline"]);
  });

  test("a peer that goes offline while the Hub is silent is kept and told once the Hub answers, unless it came back", () => {
    const { first } = pods(1);
    const { core, desk } = first, trigger = on(core, "helm.computer.offline"), events = lifecycle(first);
    const stayedOff = { id: newId("pod") as PodId, name: "server", baseUrl: "http://server:4242", capabilities: { os: "linux", arch: "x64" } as const };
    const cameBack = { id: newId("pod") as PodId, name: "mini", baseUrl: "http://mini:4242", capabilities: { os: "macos", arch: "arm64" } as const };
    const pass = (ms: number) => { now += ms; events.checkPeers(); };
    core.registerPod(stayedOff);
    core.registerPod(cameBack);
    pass(11_000);
    // Hub goes silent before either peer crosses the 60s threshold.
    desk.leads = () => false;
    pass(90_000);
    pass(60_000);
    expect(turns(core, trigger)).toEqual([]);
    // `mini` comes back before the Hub answers; `server` stays away.
    core.registerPod(cameBack);
    pass(10_000);
    // Hub answers again.
    desk.leads = () => true;
    events.checkPeers();
    expect(said(core, trigger)).toEqual(["[helm computer.offline] server went offline"]);
  });

  test("S20: a trigger for failed turns whose own turn fails starts no other, and two that cause each other stop", () => {
    const { first } = pods(1);
    const { core } = first, failed = on(core, "helm.run.failed"), blocked = on(core, "helm.task.blocked");
    lifecycle(first);
    fail(core);
    expect(turns(core, failed)).toHaveLength(1);
    failAt(core, failed);
    expect(turns(core, failed)).toHaveLength(1);

    // The turn of `failed` blocks a task, and so does what it gave to a background agent.
    const [cause] = turns(core, failed);
    const worker = core.createThread({ title: "Worker", handoff: { originThreadId: failed.threadId, originRunId: cause!.id, skill: "general", effort: "medium" } as never });
    const helper = core.startRun({ agentId: core.getDefaultRoleId()!, threadId: worker.id, targetPodId: core.podId });
    for (const by of [cause!, helper]) core.moveTaskStatus(core.createTask({ title: "Loop", status: "working" }).id, "blocked", "helm", undefined, by.id);
    expect(turns(core, blocked)).toEqual([]);
    // A turn that the owner asked for may.
    core.moveTaskStatus(core.createTask({ title: "Real", status: "working" }).id, "blocked", "helm", undefined, fail(core).id);
    expect(turns(core, blocked)).toHaveLength(1);
  });

  test("S20: at most 6 turns an hour for events of Helm, and ten in ten days are all there", () => {
    const { first } = pods(1);
    const { core, events } = first, trigger = on(core, "**"), other = on(core, "helm.task.blocked");
    lifecycle(first);
    const block = () => core.moveTaskStatus(core.createTask({ title: "Real", status: "working" }).id, "blocked");
    for (let day = 0; day < 10; day++) { block(); now += 24 * 3_600_000; }
    expect(turns(core, other)).toHaveLength(10);
    for (let n = 0; n < 8; n++) { block(); now += 60_000; }
    expect(turns(core, other)).toHaveLength(16);
    // Only those: what comes from outside is not counted.
    for (let n = 0; n < 8; n++) events.offer(event(`e${n}`));
    expect(turns(core, trigger)).toHaveLength(24);
    now += 3_600_000;
    block();
    expect(turns(core, other)).toHaveLength(17);
  });

  test("without a Hub, helm.task.overdue and helm.computer.offline only start on the trigger's home computer", () => {
    const { first, others: [second], made } = pods(2, { hub: false });
    const overdue = on(first.core, "helm.task.overdue");
    const offline = on(first.core, "helm.computer.offline");
    const external = on(first.core, "github.**");
    first.core.createTask({ title: "Overdue invoice", dueAt: at(-1_000) });
    sync(made);
    const peer = { id: newId("pod") as PodId, name: "mini", baseUrl: "http://mini:4242", capabilities: { os: "macos", arch: "arm64" } as const };
    const [e1, e2] = [lifecycle(first), lifecycle(second!)];
    first.core.registerPod(peer);
    second!.core.registerPod(peer);
    now += 11_000;
    e1.checkPeers();
    e2.checkPeers();
    now += 65_000;
    // Non-home computer (`second`) checks both overdue and peers while leading: starts nothing for home=`first` triggers.
    e2.checkOverdue();
    e2.checkPeers();
    expect(turns(second!.core, overdue)).toEqual([]);
    expect(turns(second!.core, offline)).toEqual([]);
    // External events offered on `second` still work as before.
    expect(second!.events.offer(event("gh-1"))).toHaveLength(1);
    expect(turns(second!.core, external)).toHaveLength(1);
    // Home computer (`first`) starts both once, assigned to itself.
    e1.checkOverdue();
    e1.checkPeers();
    expect(turns(first.core, overdue)).toMatchObject([{ podId: first.core.podId, topic: "helm.task.overdue" }]);
    expect(turns(first.core, offline)).toMatchObject([{ podId: first.core.podId, topic: "helm.computer.offline" }]);
  });
});
