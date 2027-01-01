import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MAIN_AGENT_ID, NOBODY, SLACK_TRIGGER_ID, type TriggerId, type When } from "@helm/protocol";
import { TokenBucket } from "../hub/client";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, startDaemon, until, type TestDaemon } from "./helpers";
import { makeMember, startHub } from "./hub-helper";

afterAll(cleanupDirs);

const TIMING = { beatMs: 100, idleBeatMs: 100, silentMs: 900, gapMs: 1_500 };

async function connectPodToHub(t: TestDaemon, hubUrl: string, apiKey: string, config: { syncData?: boolean; maxEventsPerMinute?: number; maxEventsPerBatch?: number } = {}) {
  t.daemon.secrets.set("hub_api_key", apiKey);
  const status = await t.rpc("hub.configure", {
    config: { url: hubUrl, apiKeyRef: "secret:hub_api_key", enabled: true, ...config },
  });
  expect(status.connected).toBe(true);
  await until(() => t.daemon.desk.decides().then((who) => who === "hub"));
}

async function meetAtHub(...pods: TestDaemon[]) {
  await until(() => pods.every((p) => {
    const online = new Set(p.daemon.core.listPods().computers.filter((c) => c.online).map((c) => c.podId));
    return pods.every((other) => online.has(other.daemon.core.podId));
  }));
}

describe("Helm Hub durable event router & hub.webhooks.* RPCs", () => {
  test("hub.webhooks.* CRUD and end-to-end durable routing for GitHub (incl. PR merged), Slack, and Generic webhooks", async () => {
    const h = await startHub("member@example.com");
    const t = await startDaemon({
      script: [{ text: "Handled Hub event." }],
      runTiming: TIMING,
      config: { slack: { botUserId: "UHELMBOT", ownerUserId: "UOWNER" } },
    });

    try {
      await connectPodToHub(t, h.hub.ctx.publicUrl, h.memberKey);
      const { core } = t.daemon;

      // 1. hub.webhooks.create / list / update / delete over daemon RPC.
      const ghCreated = await t.rpc("hub.webhooks.create", { name: "GitHub PRs", kind: "github" });
      expect(ghCreated.secret).toBeTruthy();
      expect(ghCreated.webhook).toMatchObject({ name: "GitHub PRs", kind: "github", enabled: true });
      expect(ghCreated.webhook.url).toStartWith(`${h.hub.ctx.publicUrl}/webhooks/`);
      const slackSecret = "slack-signing-secret";
      const slackCreated = await t.rpc("hub.webhooks.create", { name: "Slack Team", kind: "slack", slackSecret });
      expect(slackCreated.secret).toBeUndefined();
      const linearCreated = await t.rpc("hub.webhooks.create", { name: "Linear Issues", kind: "generic", linkKind: "linear_issue", externalIdPath: "data.identifier" });

      const temp = await t.rpc("hub.webhooks.create", { name: "Temp", kind: "generic" });
      const renewed = await t.rpc("hub.webhooks.newSecret", { id: temp.webhook.id });
      expect([renewed.webhook.url === temp.webhook.url, renewed.secret === temp.secret]).toEqual([true, false]);
      const listed = await t.rpc("hub.webhooks.list", {});
      expect(listed.webhooks).toHaveLength(4);
      for (const secret of [ghCreated.secret, slackSecret, renewed.secret]) expect(JSON.stringify(listed)).not.toContain(secret);
      expect((await t.rpc("hub.webhooks.update", { id: temp.webhook.id, enabled: false, name: "Paused" })).webhook).toMatchObject({ name: "Paused", enabled: false });
      expect(await t.rpc("hub.webhooks.delete", { id: temp.webhook.id })).toEqual({ deleted: true });
      expect(await t.rpc("hub.webhooks.delete", { id: temp.webhook.id })).toEqual({ deleted: false });

      // 2. Attach links to threads BEFORE webhooks hit Hub (simulating an offline pod catching up later).
      const ghTask = core.createTask({ title: "Fix hub router", status: "working" });
      core.moveTaskStatus(ghTask.id, "in_review");
      const ghChat = core.createThread({
        roleId: DEFAULT_MAIN_AGENT_ID,
        kind: "side_chat",
        title: "PR 99",
        taskId: ghTask.id,
      });
      const ghLink = core.attachThreadLink({
        threadId: ghChat.id,
        kind: "github_pr",
        externalId: "acme/helm#99",
        url: "https://github.com/acme/helm/pull/99",
        status: "open",
        watchEnabled: true,
      }).link;

      const slackChat = core.createThread({
        roleId: DEFAULT_MAIN_AGENT_ID,
        kind: "side_chat",
        title: "Customer escalation",
      });
      core.attachThreadLink({
        threadId: slackChat.id,
        kind: "slack_thread",
        externalId: "C-INC:1700000100.000200",
        watchEnabled: true,
      });

      const linearChat = core.createThread({
        roleId: DEFAULT_MAIN_AGENT_ID,
        kind: "side_chat",
        title: "Linear ENG-77",
      });
      core.attachThreadLink({
        threadId: linearChat.id,
        kind: "linear_issue",
        externalId: "ENG-77",
        watchEnabled: true,
      });

      // Also link a second chat to the whole webhook, and one trigger for what it takes in.
      const allChat = core.createThread({
        roleId: DEFAULT_MAIN_AGENT_ID,
        kind: "side_chat",
        title: "All Linear events",
      });
      core.attachThreadLink({
        threadId: allChat.id,
        kind: "webhook",
        externalId: linearCreated.webhook.id,
        watchEnabled: true,
      });
      const { item: trigger } = await t.rpc("triggers.save", { name: "Linear", say: "Look at it", when: { kind: "event", topic: "webhook.**", about: ["Linear Issues"] } });

      // 3. Send signed webhooks to Hub while pod has NOT polled yet!
      const postGh = async (event: string, delivery: string, payload: unknown) => {
        const body = JSON.stringify(payload);
        const res = await fetch(ghCreated.webhook.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-github-event": event,
            "x-github-delivery": delivery,
            "x-hub-signature-256": `sha256=${hmacSha256Hex(ghCreated.secret, body)}`,
          },
          body,
        });
        expect(res.status).toBe(202);
      };

      await postGh("issue_comment", "hub-gh-1", {
        action: "created",
        repository: { full_name: "acme/helm" },
        sender: { login: "reviewer1" },
        issue: { number: 99, pull_request: {} },
        comment: { id: 9901, body: "LGTM after squashing!", html_url: "https://github.com/acme/helm/pull/99#issuecomment-9901", user: { login: "reviewer1" } },
      });

      await postGh("pull_request", "hub-gh-2", {
        action: "closed",
        repository: { full_name: "acme/helm" },
        sender: { login: "reviewer1" },
        pull_request: {
          number: 99,
          title: "Durable Hub event router",
          merged: true,
          merged_at: "2026-12-26T12:00:00Z",
          merged_by: { login: "reviewer1" },
          merge_commit_sha: "cafebabe0001",
          html_url: "https://github.com/acme/helm/pull/99",
          head: { sha: "1234567abcdef", ref: "hub-router" },
          base: { ref: "master" },
        },
      });

      const postSlack = async (payload: unknown) => {
        const body = JSON.stringify(payload);
        const ts = String(Math.floor(Date.now() / 1000));
        const res = await fetch(slackCreated.webhook.url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": ts,
            "x-slack-signature": `v0=${hmacSha256Hex(slackSecret, `v0:${ts}:${body}`)}`,
          },
          body,
        });
        expect(res.status).toBe(200);
      };

      // Self-bot Slack event (must be suppressed)
      await postSlack({
        type: "event_callback",
        team_id: "T1",
        event_id: "EvBot1",
        authorizations: [{ user_id: "UHELMBOT", is_bot: true }],
        event: { type: "message", user: "UHELMBOT", text: "bot echo", channel: "C-INC", ts: "1700000101.000100", thread_ts: "1700000100.000200" },
      });
      // Human reply in linked Slack thread -> routes directly to slackChat
      await postSlack({
        type: "event_callback",
        team_id: "T1",
        event_id: "EvLinked1",
        authorizations: [{ user_id: "UHELMBOT", is_bot: true }],
        event: { type: "message", user: "UTEAM", text: "Customer confirmed the workaround works", channel: "C-INC", ts: "1700000102.000100", thread_ts: "1700000100.000200" },
      });
      // A Slack message that no chat is linked to goes to Helm's main chat.
      await postSlack({
        type: "event_callback",
        team_id: "T1",
        event_id: "EvGeneral1",
        authorizations: [{ user_id: "UHELMBOT", is_bot: true }],
        event: { type: "message", user: "UTEAM", text: "General channel update", channel: "C-GENERAL", ts: "1700000200.000100" },
      });

      // Generic webhook source with externalIdPath `data.identifier` = "ENG-77"
      const linearBody = JSON.stringify({
        summary: "P0 regression on checkout",
        data: { identifier: "ENG-77", state: "Urgent" },
      });
      const linearRes = await fetch(linearCreated.webhook.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "lin-ev-1",
          "x-helm-signature": `sha256=${hmacSha256Hex(linearCreated.secret, linearBody)}`,
        },
        body: linearBody,
      });
      expect(linearRes.status).toBe(202);

      // 4. Pod comes online and pulls all queued events from Hub!
      const sync = await t.rpc("hub.syncNow", {});
      expect(sync.eventsProcessed).toBe(6);

      // Verify GitHub PR comment + PR merge both delivered to ghChat, link marked merged, task shipped.
      const ghMsgs = core.threads.transcript(ghChat.id).filter((m) => m.authorId === "github-pr-watcher");
      expect(ghMsgs).toHaveLength(2);
      expect(ghMsgs[0]!.content).toContain("LGTM after squashing!");
      expect(ghMsgs[1]!.content).toContain("was merged by @reviewer1 into master");
      expect(core.getThreadLink(ghLink.id)).toMatchObject({ status: "merged", watchEnabled: false });
      expect(core.getThreadLink(ghLink.id)!.meta.merged).toBe(true);
      expect(core.tasks.get(ghTask.id)!.status).toBe("shipped");

      // The linked chat has the human message (not the bot's), and only that chat; the other one went to Helm's main chat.
      const slackMsgs = core.listThreadMessages(slackChat.id).items.filter((m) => m.authorId === "UTEAM");
      expect(slackMsgs).toHaveLength(1);
      expect(slackMsgs[0]!.content).toContain("Customer confirmed the workaround works");
      expect(core.listThreadMessages(slackChat.id).items.some((m) => m.content.includes("bot echo"))).toBe(false);
      const main = core.threads.transcript(core.ensureRoleMainThread().id).filter((m) => m.authorType === "team_member");
      expect(main.map((m) => m.content)).toEqual([expect.stringContaining("[slack C-GENERAL] General channel update")]);

      // The generic webhook went to both the chat of ENG-77 and the chat of the whole webhook, and started the trigger.
      const linearMsgs = core.listThreadMessages(linearChat.id).items.filter((m) => m.authorId === `hub-webhook:${linearCreated.webhook.id}`);
      expect(linearMsgs).toHaveLength(1);
      expect(linearMsgs[0]!.content).toContain("P0 regression on checkout");
      expect(linearMsgs[0]!.content).toContain("linear_issue: ENG-77");

      const allMsgs = core.listThreadMessages(allChat.id).items.filter((m) => m.authorId === `hub-webhook:${linearCreated.webhook.id}`);
      expect(allMsgs).toHaveLength(1);
      expect(allMsgs[0]!.content).toContain("P0 regression on checkout");

      const [started] = core.runs.list({ triggerId: trigger.id as TriggerId }).items;
      expect(started).toMatchObject({ topic: "webhook.linear-issues", threadId: trigger.threadId });
      expect(core.threads.transcript(trigger.threadId)[0]!.content).toContain("P0 regression on checkout");

      // With a Hub every one of these turns waits for whoever the Hub gives it to.
      expect(core.listRuns().items.every((run) => run.podId === NOBODY || run.epoch > 1)).toBe(true);
      expect(await t.daemon.hubClient.pollEvents()).toBe(0);
    } finally {
      await t.stop();
      await h.stop();
    }
  });

  const replies = () => Array.from({ length: 6 }, () => ({ text: "ok" }));
  let commentId = 0;
  const comment = (number: number, body: string) => ({
    action: "created", repository: { full_name: "acme/app" }, sender: { login: "alice" },
    issue: { number, pull_request: {} }, comment: { id: ++commentId, body, user: { login: "alice" } },
  });
  type Target = { webhook: { url: string }; secret: string };
  async function send(target: Target, event: string, payload: object) {
    const raw = JSON.stringify(payload);
    const res = await fetch(target.webhook.url, {
      method: "POST", body: raw,
      headers: { "content-type": "application/json", "x-github-event": event, "x-github-delivery": crypto.randomUUID(), "x-hub-signature-256": `sha256=${hmacSha256Hex(target.secret, raw)}` },
    });
    expect(res.status).toBe(202);
  }
  const sendComment = (target: Target, number: number, body: string) => send(target, "issue_comment", comment(number, body));
  const linkPr = (t: TestDaemon, number: number) => {
    const chat = t.daemon.core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: `PR ${number}` });
    t.daemon.core.attachThreadLink({ threadId: chat.id, kind: "github_pr", externalId: `acme/app#${number}`, watchEnabled: true });
    return () => t.daemon.core.threads.transcript(chat.id).filter((m) => m.authorId === "github-pr-watcher").map((m) => m.content.split("\n\n")[1]);
  };
  const watch = (t: TestDaemon, when: Partial<Extract<When, { kind: "event" }>>) => {
    const { core } = t.daemon;
    const trigger = core.saveTrigger({ name: "PRs", say: "Look at it", threadId: core.createThread({ title: "PRs" }).id, when: { kind: "event", topic: "github.**", about: [], ...when } });
    const said = () => core.threads.transcript(trigger.threadId).filter((m) => m.authorType !== "agent").map((m) => m.content.split(": ").at(-1)!.split("\n")[0]);
    return { trigger, said };
  };
  /** On whichever computer is the one that asks at that moment. */
  const poll = (t: TestDaemon) => {
    t.daemon.desk.leads = () => true;
    return t.daemon.hubClient.pollEvents();
  };
  const ids = (t: TestDaemon) => t.daemon.core.listRuns({ limit: 200 }).items.map((run) => run.id).sort();

  test("S16, S19: what waited while all were off is read in order, each once; the computer that takes over sees only the new one", async () => {
    const h = await startHub("me@example.com");
    const [a, b] = [await startDaemon({ script: replies(), runTiming: TIMING }), await startDaemon({ script: replies(), runTiming: TIMING })];
    try {
      for (const t of [a, b]) await connectPodToHub(t, h.hub.ctx.publicUrl, h.memberKey, { maxEventsPerMinute: 200, maxEventsPerBatch: 50 });
      await meetAtHub(a, b);
      (a.daemon.hubClient as unknown as { bucket: TokenBucket }).bucket = new TokenBucket(200, Date.now);
      const target = await a.rpc("hub.webhooks.create", { name: "PRs", kind: "github" });
      const [all, other] = [watch(a, { topic: "github.issue_comment.*" }), watch(a, { topic: "github.pull_request.*", about: ["acme/*"] })];
      const texts = Array.from({ length: 40 }, (_, n) => `comment ${n}`);
      for (const text of texts) await sendComment(target, 1, text);
      await send(target, "pull_request", { action: "opened", repository: { full_name: "acme/app" }, sender: { login: "alice" }, pull_request: { number: 2, title: "two" } });
      expect(await poll(a)).toBe(41);
      expect(all.said()).toEqual(texts);
      expect(other.said()).toEqual(["two"]);

      // `a` goes away. `b` knows the triggers from the Hub, and gets only what nobody was done with.
      await sendComment(target, 1, "a new one");
      expect(await poll(b)).toBe(1);
      const there = b.daemon.core.threads.transcript(all.trigger.threadId).filter((m) => m.authorType !== "agent");
      expect(there.map((m) => m.content)).toHaveLength(41);
      expect(there.at(-1)!.content).toContain("a new one");
    } finally {
      await a.stop(); await b.stop(); await h.stop();
    }
  });

  test("S17: a computer that dies after it got an event, before it wrote, before the sync, or before it said so, leaves it to the next one: one turn each time", async () => {
    const h = await startHub("me@example.com");
    const [a, b] = [await startDaemon({ script: replies(), runTiming: TIMING }), await startDaemon({ script: replies(), runTiming: TIMING })];
    try {
      for (const t of [a, b]) await connectPodToHub(t, h.hub.ctx.publicUrl, h.memberKey);
      await meetAtHub(a, b);
      const target = await a.rpc("hub.webhooks.create", { name: "PRs", kind: "github" });
      const { trigger, said } = watch(a, {});
      const chat = linkPr(a, 3);
      expect(await a.daemon.desk.sync()).toBe(true);
      const turns = (t: TestDaemon) => t.daemon.core.runs.list({ triggerId: trigger.id }).items.map((run) => run.id);

      // Before it wrote anything.
      const { handleEvent } = a.daemon.hubEventRouter;
      a.daemon.hubEventRouter.handleEvent = () => { throw new Error("killed"); };
      await sendComment(target, 3, "first");
      expect(await poll(a)).toBe(0);
      a.daemon.hubEventRouter.handleEvent = handleEvent;
      expect(await poll(b)).toBe(1);
      expect(turns(b)).toHaveLength(1);

      // After it wrote, before the Hub had it; and after the Hub had it, before it said that the event is done.
      for (const [n, syncs] of [[2, 1], [3, 2]] as const) {
        const { sync } = a.daemon.desk;
        let left: number = syncs;
        a.daemon.desk.sync = async () => left-- > 0 && await sync() && (syncs === 1 || left > 0);
        await sendComment(target, 3, `time ${n}`);
        expect(await poll(a)).toBe(0);
        a.daemon.desk.sync = sync;
        expect(turns(a)).toHaveLength(n);
        expect(await poll(b)).toBe(1);
        expect(turns(b)).toHaveLength(n);
        expect(await poll(a)).toBe(0);
      }
      // The one that died is back. The same turns, and each chat has each comment once.
      expect(await a.daemon.desk.sync() && await b.daemon.desk.sync() && await a.daemon.desk.sync()).toBe(true);
      expect(ids(a)).toEqual(ids(b));
      expect([chat().sort(), said().sort()]).toEqual([["first", "time 2", "time 3"], ["first", "time 2", "time 3"]]);
    } finally {
      await a.stop(); await b.stop(); await h.stop();
    }
  });

  test("tasks and links are brought up to date once, and a chat gets only what came after it was linked", async () => {
    const h = await startHub("me@example.com");
    const t = await startDaemon({ script: replies(), runTiming: TIMING });
    try {
      await connectPodToHub(t, h.hub.ctx.publicUrl, h.memberKey);
      const target = await t.rpc("hub.webhooks.create", { name: "PRs", kind: "github" });
      const { core } = t.daemon, pull = (number: number, extra: object) => ({ number, title: `PR ${number}`, head: { sha: "1234567abc", ref: "b" }, base: { ref: "main" }, html_url: `https://github.com/acme/app/pull/${number}`, ...extra });
      const event = (action: string, number: number, extra: object = {}) => send(target, "pull_request", { action, repository: { full_name: "acme/app" }, sender: { login: "alice" }, pull_request: pull(number, extra) });

      const task = core.createTask({ title: "Fix it", status: "working" });
      await event("opened", 5, { title: `${task.key} fix it` }); await poll(t);
      expect(core.tasks.get(task.id)!.pr).toMatchObject({ repo: "acme/app", number: 5 });

      // A link nobody watches still learns of the merge, and its task ships.
      const quiet = core.createTask({ title: "Quiet", status: "working" }), side = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "Quiet", taskId: quiet.id });
      const link = core.attachThreadLink({ threadId: side.id, kind: "github_pr", externalId: "acme/app#8", watchEnabled: false }).link;
      await event("closed", 8, { merged: true }); await poll(t);
      expect([core.getThreadLink(link.id)!.status, core.tasks.get(quiet.id)!.status]).toEqual(["merged", "shipped"]);

      // Opened again after it shipped, a task stays open when the merge comes late.
      const again = core.createTask({ title: "Again", status: "working" });
      core.updateTask(again.id, { pr: { ...core.tasks.get(task.id)!.pr!, number: 6 } }, "owner");
      core.moveTaskStatus(again.id, "ready"); core.moveTaskStatus(again.id, "shipped"); core.moveTaskStatus(again.id, "working");
      await event("closed", 6, { merged: true, merged_at: "2026-01-01T00:00:00Z" }); await poll(t);
      expect(core.tasks.get(again.id)!.status).toBe("working");

      // Slack sends a mention twice. Helm answers once.
      const slack = await t.rpc("hub.webhooks.create", { name: "S", kind: "slack", slackSecret: "slack-signing-secret" });
      for (const type of ["message", "app_mention"]) {
        const raw = JSON.stringify({ type: "event_callback", team_id: "T", event_id: type, event: { type, user: "U", text: "hello there", channel: "C1", ts: "1700000000.000100" } }), ts = String(Math.floor(Date.now() / 1000));
        expect((await fetch(slack.webhook.url, { method: "POST", body: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hmacSha256Hex("slack-signing-secret", `v0:${ts}:${raw}`)}` } })).status).toBe(200);
        expect(await poll(t)).toBe(1);
      }
      expect(core.runs.list({ triggerId: SLACK_TRIGGER_ID }).items).toHaveLength(1);

      // What waited since before the chat was linked is not for it.
      await sendComment(target, 9, "long ago");
      h.hub.store.raw.run("UPDATE hub_events SET received_at = '2026-01-01T00:00:00.000Z' WHERE payload_json LIKE '%long ago%'");
      const late = linkPr(t, 9);
      await sendComment(target, 9, "from now on"); await poll(t);
      expect(late()).toEqual(["from now on"]);
    } finally {
      await t.stop(); await h.stop();
    }
  });

  test("this computer signs in with an invite link: its key is in no answer, and the link works once", async () => {
    const h = await startHub("alice@example.com");
    const t = await startDaemon({ script: replies() });
    try {
      const link = async () => ((await (await fetch(`${h.hub.ctx.publicUrl}/api/me/invites`, { method: "POST", headers: { authorization: `Bearer ${h.memberKey}` } })).json()) as { invite: { url: string } }).invite.url;
      const refused = async (link: string) => JSON.stringify((await t.rpcRaw("hub.join", { link })).body);
      expect(await refused(h.hub.ctx.publicUrl)).toContain("not an invite link");
      const first = await link();
      const status = await t.rpc("hub.join", { link: first });
      expect(status).toMatchObject({ connected: true, identity: { email: "alice@example.com" } });
      const key = t.daemon.secrets.resolveRef("secret:hub_api_key")!;
      expect(key).toStartWith("hk_");
      expect(JSON.stringify([status, await t.rpc("hub.account", {})])).not.toContain(key);
      expect(await refused(first)).toContain("already used");

      const { devices } = await t.rpc("hub.account", {});
      expect(devices.find((d: { current?: boolean }) => d.current)?.label).toBe(t.daemon.config.podName);
      // `helm hub login` later does not replace the key this computer has, but gives one to a computer that has none.
      const dir = t.daemon.config.dataDir, file = join(dir, "hub-cli.json");
      writeFileSync(file, JSON.stringify({ url: h.hub.ctx.publicUrl, apiKey: "hk_from_cli", account: { hubId: status.identity.hubId, email: "alice@example.com" } }));
      expect(t.daemon.hubClient.bootstrapFromCliCredentials(dir, t.daemon.secrets)).toBe(false);
      t.daemon.secrets.delete("hub_api_key");
      expect(t.daemon.hubClient.bootstrapFromCliCredentials(dir, t.daemon.secrets)).toBe(true);
      expect(t.daemon.secrets.resolveRef("secret:hub_api_key")).toBe("hk_from_cli");
    } finally {
      await t.stop();
      await h.stop();
    }
  });

  test("two people on the same repo each get what their own webhook took in, and nothing of the other's", async () => {
    const h = await startHub("alice@example.com");
    const bobKey = await makeMember(h.hub, { email: "bob@example.com", role: "admin" });
    const [alice, bob] = [await startDaemon({ script: replies(), runTiming: TIMING }), await startDaemon({ script: replies(), runTiming: TIMING })];
    try {
      await connectPodToHub(alice, h.hub.ctx.publicUrl, h.memberKey); await connectPodToHub(bob, h.hub.ctx.publicUrl, bobKey);
      const [hers, his] = [await alice.rpc("hub.webhooks.create", { name: "PRs", kind: "github" }), await bob.rpc("hub.webhooks.create", { name: "PRs", kind: "github" })];
      expect((await bob.rpc("hub.webhooks.list", {})).webhooks.map((w: { id: string }) => w.id)).toEqual([his.webhook.id]);
      expect((await bob.rpcRaw("hub.webhooks.update", { id: hers.webhook.id, enabled: false })).body).toMatchObject({ ok: false, error: { code: "not_found" } });
      const [aliceSaw, bobSaw] = [linkPr(alice, 1), linkPr(bob, 1)];
      await sendComment(hers, 1, "for alice"); await sendComment(his, 1, "for bob");
      expect([await bob.daemon.hubClient.pollEvents(), await alice.daemon.hubClient.pollEvents()]).toEqual([1, 1]);
      expect([aliceSaw(), bobSaw()]).toEqual([["for alice"], ["for bob"]]);
    } finally {
      await alice.stop(); await bob.stop(); await h.stop();
    }
  });

});
