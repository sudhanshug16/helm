import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_MAIN_AGENT_ID, HUB_EVENT_HANDLERS, newId, type HubQueuedEvent, type HubWebhookId } from "@helm/protocol";
import { HubClient, HUB_LAST_EVENT_SEQ_KEY } from "../hub/client";
import { HubEventRouter } from "../hub/event-router";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";
import { makeMember, startHub } from "./hub-helper";

afterAll(cleanupDirs);

const WEBHOOK = newId("hubWebhook") as HubWebhookId;

async function connectPodToHub(t: TestDaemon, hubUrl: string, apiKey: string, config: { syncData?: boolean } = {}) {
  t.daemon.secrets.set("hub_api_key", apiKey);
  const status = await t.rpc("hub.configure", {
    config: { url: hubUrl, apiKeyRef: "secret:hub_api_key", enabled: true, ...config },
  });
  expect(status.connected).toBe(true);
}

describe("Helm Hub durable event router & hub.webhooks.* RPCs", () => {
  test("hub.webhooks.* CRUD and end-to-end durable routing for GitHub (incl. PR merged), Slack, and Generic webhooks", async () => {
    const h = await startHub("member@example.com");
    const t = await startDaemon({
      script: [{ text: "Handled Hub event." }],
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

      // Also link a second chat to the whole webhook AND add a create_task routing rule for EventBus.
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
      await t.rpc("routing.rules.upsert", {
        rule: {
          name: "Linear P0 rule",
          source: "webhook",
          matchPattern: "Linear Issues:*P0*",
          targetRoleId: DEFAULT_MAIN_AGENT_ID,
          action: "create_task",
          priority: 100,
        },
      });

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
      // Unlinked Slack message -> falls back to SlackConnector.handleEnvelope -> EventBus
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

      // Verify Slack linked thread received human message (not bot echo) and unlinked went to EventBus.
      const slackMsgs = core.listThreadMessages(slackChat.id).items.filter((m) => m.authorId === "UTEAM");
      expect(slackMsgs).toHaveLength(1);
      expect(slackMsgs[0]!.content).toContain("Customer confirmed the workaround works");
      expect(core.listThreadMessages(slackChat.id).items.some((m) => m.content.includes("bot echo"))).toBe(false);
      const slackEvents = core.events.list({ source: "slack" }).items;
      expect(slackEvents.some((e) => e.channelOrRepo === "C-GENERAL" && e.summary.includes("General channel update"))).toBe(true);

      // Verify Generic webhook delivered to BOTH `(linear_issue, ENG-77)` chat AND `(webhook, <its id>)` chat AND fired EventBus create_task rule!
      const linearMsgs = core.listThreadMessages(linearChat.id).items.filter((m) => m.authorId === `hub-webhook:${linearCreated.webhook.id}`);
      expect(linearMsgs).toHaveLength(1);
      expect(linearMsgs[0]!.content).toContain("P0 regression on checkout");
      expect(linearMsgs[0]!.content).toContain("linear_issue: ENG-77");

      const allMsgs = core.listThreadMessages(allChat.id).items.filter((m) => m.authorId === `hub-webhook:${linearCreated.webhook.id}`);
      expect(allMsgs).toHaveLength(1);
      expect(allMsgs[0]!.content).toContain("P0 regression on checkout");

      const createdTasks = core.listTasks({ query: "P0 regression" }).items;
      expect(createdTasks.length).toBeGreaterThanOrEqual(1);

      // Let all woken AgentRuntime runs settle cleanly.
      for (const run of core.listActiveRuns()) {
        await t.daemon.runtime.waitForRun(run.id);
      }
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
  const settle = async (...pods: TestDaemon[]) => { for (const t of pods) for (const run of t.daemon.core.listActiveRuns()) await t.daemon.runtime.waitForRun(run.id); };

  test("two computers of one person: the one with the chat gets the event whoever polls first, once, also after a failure", async () => {
    const h = await startHub("me@example.com");
    const [laptop, desktop] = [await startDaemon({ script: replies() }), await startDaemon({ script: replies() })];
    try {
      // Their chats stay apart. With sync on, both would know the chat, and one of them alone would poll.
      for (const t of [laptop, desktop]) await connectPodToHub(t, h.hub.ctx.publicUrl, h.memberKey, { syncData: false });
      const target = await laptop.rpc("hub.webhooks.create", { name: "PRs", kind: "github" });
      const events = (t: TestDaemon) => t.daemon.core.events.list({ source: "github" }).items.length;

      // The computer without the chat polls first. The other one still gets it.
      const onLaptop = linkPr(laptop, 1);
      await sendComment(target, 1, "first");
      expect(await desktop.daemon.hubClient.pollEvents()).toBe(1);
      expect(await laptop.daemon.hubClient.pollEvents()).toBe(1);
      expect(onLaptop()).toEqual(["first"]);

      // The computer with the chat polls first. The other one leaves it alone.
      const before = events(desktop);
      await sendComment(target, 1, "second");
      await laptop.daemon.hubClient.pollEvents(); await desktop.daemon.hubClient.pollEvents();
      expect([onLaptop(), events(desktop)]).toEqual([["first", "second"], before]);

      // Both have a chat for it, and the first one fails: it lets go, keeps its place, and the other takes it.
      const [here, there] = [linkPr(laptop, 2), linkPr(desktop, 2)];
      const place = laptop.daemon.core.settings.get<number>(HUB_LAST_EVENT_SEQ_KEY, 0), handle = laptop.daemon.github.handleParsedEvent.bind(laptop.daemon.github);
      (laptop.daemon.github as any).handleParsedEvent = () => { (laptop.daemon.github as any).handleParsedEvent = handle; throw new Error("database busy"); };
      await sendComment(target, 2, "third");
      expect(await laptop.daemon.hubClient.pollEvents()).toBe(0);
      expect(laptop.daemon.core.settings.get<number>(HUB_LAST_EVENT_SEQ_KEY, 0)).toBe(place);
      expect([await desktop.daemon.hubClient.pollEvents(), await laptop.daemon.hubClient.pollEvents()]).toEqual([1, 1]);
      expect([here(), there()]).toEqual([[], ["third"]]);
      await settle(laptop, desktop);
    } finally {
      await laptop.stop(); await desktop.stop(); await h.stop();
    }
  });

  test("tasks and links are brought up to date on every computer, whoever polls first; only one tells a chat, and only what came after it was linked", async () => {
    const h = await startHub("me@example.com");
    const [first, second] = [await startDaemon({ script: replies() }), await startDaemon({ script: replies() })];
    try {
      for (const t of [first, second]) await connectPodToHub(t, h.hub.ctx.publicUrl, h.memberKey, { syncData: false });
      const target = await first.rpc("hub.webhooks.create", { name: "PRs", kind: "github" });
      const both = async () => { await first.daemon.hubClient.pollEvents(); await second.daemon.hubClient.pollEvents(); };
      const { core } = second.daemon, pull = (number: number, extra: object) => ({ number, title: `PR ${number}`, head: { sha: "1234567abc", ref: "b" }, base: { ref: "main" }, html_url: `https://github.com/acme/app/pull/${number}`, ...extra });
      const event = (action: string, number: number, extra: object = {}) => send(target, "pull_request", { action, repository: { full_name: "acme/app" }, sender: { login: "alice" }, pull_request: pull(number, extra) });

      // A new PR that names a task the first computer doesn't have.
      const task = core.createTask({ title: "Fix it", status: "working" });
      await event("opened", 5, { title: `${task.key} fix it` }); await both();
      expect(core.tasks.get(task.id)!.pr).toMatchObject({ repo: "acme/app", number: 5 });

      // The task here, the chat there.
      const chat = linkPr(first, 5);
      await sendComment(target, 5, "for the chat"); await second.daemon.hubClient.pollEvents(); await first.daemon.hubClient.pollEvents();
      expect(chat()).toEqual(["for the chat"]);

      // A link nobody watches still learns of the merge, and its task ships.
      const quiet = core.createTask({ title: "Quiet", status: "working" }), side = core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "Quiet", taskId: quiet.id });
      const link = core.attachThreadLink({ threadId: side.id, kind: "github_pr", externalId: "acme/app#8", watchEnabled: false }).link;
      await event("closed", 8, { merged: true }); await both();
      expect([core.getThreadLink(link.id)!.status, core.tasks.get(quiet.id)!.status]).toEqual(["merged", "shipped"]);

      // Opened again after it shipped, a task stays open when a computer that is behind sees the merge.
      const again = core.createTask({ title: "Again", status: "working" });
      core.updateTask(again.id, { pr: { ...core.tasks.get(task.id)!.pr!, number: 6 } }, "owner");
      core.moveTaskStatus(again.id, "ready"); core.moveTaskStatus(again.id, "shipped"); core.moveTaskStatus(again.id, "working");
      await event("closed", 6, { merged: true, merged_at: "2026-01-01T00:00:00Z" }); await both();
      expect(core.tasks.get(again.id)!.status).toBe("working");

      // Slack sends a mention twice. One computer answers the two.
      const slack = await first.rpc("hub.webhooks.create", { name: "S", kind: "slack", slackSecret: "slack-signing-secret" });
      const mention = async (type: string) => {
        const raw = JSON.stringify({ type: "event_callback", team_id: "T", event_id: type, event: { type, user: "U", text: "hello there", channel: "C1", ts: "1700000000.000100" } }), ts = String(Math.floor(Date.now() / 1000));
        expect((await fetch(slack.webhook.url, { method: "POST", body: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hmacSha256Hex("slack-signing-secret", `v0:${ts}:${raw}`)}` } })).status).toBe(200);
      };
      const heard = () => [first, second].map((t) => t.daemon.core.events.list({ source: "slack" }).items.length);
      await mention("message"); await first.daemon.hubClient.pollEvents(); await mention("app_mention"); await second.daemon.hubClient.pollEvents(); await first.daemon.hubClient.pollEvents();
      expect(heard()).toEqual([1, 0]);

      // A chat linked later doesn't get what went before, from a computer that is behind.
      await sendComment(target, 9, "long ago"); await first.daemon.hubClient.pollEvents();
      h.hub.store.raw.run("UPDATE hub_events SET received_at = '2026-01-01T00:00:00.000Z' WHERE payload_json LIKE '%long ago%'");
      const late = linkPr(second, 9);
      await sendComment(target, 9, "from now on"); await second.daemon.hubClient.pollEvents();
      expect(late()).toEqual(["from now on"]);
      await settle(first, second);
    } finally {
      await first.stop(); await second.stop(); await h.stop();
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
    const [alice, bob] = [await startDaemon({ script: replies() }), await startDaemon({ script: replies() })];
    try {
      await connectPodToHub(alice, h.hub.ctx.publicUrl, h.memberKey); await connectPodToHub(bob, h.hub.ctx.publicUrl, bobKey);
      const [hers, his] = [await alice.rpc("hub.webhooks.create", { name: "PRs", kind: "github" }), await bob.rpc("hub.webhooks.create", { name: "PRs", kind: "github" })];
      expect((await bob.rpc("hub.webhooks.list", {})).webhooks.map((w: { id: string }) => w.id)).toEqual([his.webhook.id]);
      expect((await bob.rpcRaw("hub.webhooks.update", { id: hers.webhook.id, enabled: false })).body).toMatchObject({ ok: false, error: { code: "not_found" } });
      const [aliceSaw, bobSaw] = [linkPr(alice, 1), linkPr(bob, 1)];
      await sendComment(hers, 1, "for alice"); await sendComment(his, 1, "for bob");
      expect([await bob.daemon.hubClient.pollEvents(), await alice.daemon.hubClient.pollEvents()]).toEqual([1, 1]);
      expect([aliceSaw(), bobSaw()]).toEqual([["for alice"], ["for bob"]]);
      await settle(alice, bob);
    } finally {
      await alice.stop(); await bob.stop(); await h.stop();
    }
  });

  test("HubClient.pollOnce stops advancing lastSeq on the failing event while still acking earlier successful events in the batch", async () => {
    const t = await startDaemon();
    try {
      const { core } = t.daemon;
      const acks: number[] = [];
      const events: HubQueuedEvent[] = [
        { seq: 10, id: "evt_10", topic: "custom.ok", source: "demo", webhookId: WEBHOOK, payload: {}, headers: {}, receivedAt: "2026-12-26T00:00:00Z" },
        { seq: 11, id: "evt_11", topic: "custom.boom", source: "demo", webhookId: WEBHOOK, payload: {}, headers: {}, receivedAt: "2026-12-26T00:01:00Z" },
        { seq: 12, id: "evt_12", topic: "custom.later", source: "demo", webhookId: WEBHOOK, payload: {}, headers: {}, receivedAt: "2026-12-26T00:02:00Z" },
      ];
      let fail11 = true;
      const handled: string[] = [];

      const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname === "/api/me") {
          return new Response(
            JSON.stringify({
              hubId: "hub_1",
              userId: "u1",
              email: "a@b.c",
              name: "A",
              role: "member",
              gitUserRepoUrl: "https://hub.test/git/u1.git",
              gitOrgRepoUrl: "https://hub.test/git/org.git",
              allowedProviders: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (u.pathname === "/api/events/poll") {
          const after = Number(u.searchParams.get("afterSeq") ?? "0");
          return new Response(JSON.stringify({ events: events.filter((e) => e.seq > after) }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        if (u.pathname === "/api/events/ack") {
          const body = JSON.parse(String(init?.body)) as { lastSeq: number };
          acks.push(body.lastSeq);
          return new Response(JSON.stringify({ ok: true, lastAckSeq: body.lastSeq }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("not found", { status: 404 });
      }) as typeof fetch;

      const client = new HubClient({
        core,
        secrets: { resolveRef: () => "hk_test", set: () => {} },
        fetch: mockFetch,
        onEvent: async (ev) => {
          if (ev.id === "evt_11" && fail11) {
            fail11 = false;
            throw new Error("transient outage");
          }
          handled.push(ev.id);
        },
      });
      await client.configure({ url: "https://hub.test", apiKeyRef: "secret:k", enabled: true });

      // First poll: evt_10 succeeds and is acked; evt_11 fails -> stops before advancing past 10.
      expect(await client.pollEvents()).toBe(1);
      expect(handled).toEqual(["evt_10"]);
      expect(acks).toEqual([10]);
      expect(core.settings.get<number>(HUB_LAST_EVENT_SEQ_KEY, 0)).toBe(10);

      // Next poll: retries evt_11 and processes evt_12, then acks 12!
      expect(await client.pollEvents()).toBe(2);
      expect(handled).toEqual(["evt_10", "evt_11", "evt_12"]);
      expect(acks).toEqual([10, 12]);
      expect(core.settings.get<number>(HUB_LAST_EVENT_SEQ_KEY, 0)).toBe(12);
    } finally {
      await t.stop();
    }
  });

  test("HubEventRouter lets go of an event when a handler throws, and marks a chat only after it got the message", async () => {
    const t = await startDaemon();
    try {
      const released: Array<{ eventId: string; key: string }> = [];
      const router = new HubEventRouter({
        core: t.daemon.core,
        bus: t.daemon.bus,
        hubClient: {
          claimEvent: async () => ({ claimed: true, claimedBy: null }),
          releaseEventClaim: async (eventId, key) => {
            released.push({ eventId, key });
            return { ok: true, released: true };
          },
        },
        github: {
          handleParsedEvent: () => {
            throw new Error("db locked");
          },
        },
        slack: t.daemon.slack,
      });

      await expect(
        router.handleEvent({
          seq: 1,
          id: "evt_fail",
          topic: "github.issue_comment.created",
          source: "github",
          webhookId: WEBHOOK,
          payload: {},
          headers: { "x-github-event": "issue_comment", "x-helm-webhook-kind": "github" },
          receivedAt: "2026-12-26T00:00:00Z",
        }),
      ).rejects.toThrow("db locked");
      expect(released).toEqual([{ eventId: "evt_fail", key: HUB_EVENT_HANDLERS.unlinked }]);

      // Transient sendToThread failure in routeSlack & routeGeneric must NOT markSeen before delivery succeeds,
      // so subsequent retries deliver cleanly.
      const retryChat = t.daemon.core.createThread({ kind: "side_chat", title: "Retry durability chat" });
      const slackLink = t.daemon.core.attachThreadLink({
        threadId: retryChat.id,
        kind: "slack_thread",
        externalId: "C-RETRY:1700000900.000100",
        watchEnabled: true,
      }).link;
      const genericLink = t.daemon.core.attachThreadLink({
        threadId: retryChat.id,
        kind: "linear_issue",
        externalId: "ENG-RETRY",
        watchEnabled: true,
      }).link;

      let failOnce = true;
      const origSend = t.daemon.core.sendToThread.bind(t.daemon.core);
      const flakyCore = Object.create(t.daemon.core, {
        sendToThread: {
          value: (...args: Parameters<typeof origSend>) => {
            if (failOnce) {
              failOnce = false;
              throw new Error("transient send failure");
            }
            return origSend(...args);
          },
        },
      }) as typeof t.daemon.core;
      const retryRouter = new HubEventRouter({
        core: flakyCore,
        bus: t.daemon.bus,
        hubClient: {
          claimEvent: async () => ({ claimed: true, claimedBy: null }),
          releaseEventClaim: async (eventId, key) => {
            released.push({ eventId, key });
            return { ok: true, released: true };
          },
        },
        github: t.daemon.github,
        slack: t.daemon.slack,
      });

      const slackEv = {
        seq: 3,
        id: "evt_slack_retry",
        topic: "slack.message",
        source: "slack",
        webhookId: WEBHOOK,
        payload: {
          type: "event_callback",
          team_id: "T1",
          event_id: "EvRetry1",
          event: { type: "message", user: "U1", text: "Retry me", channel: "C-RETRY", ts: "1700000901.000100", thread_ts: "1700000900.000100" },
        },
        headers: { "x-helm-webhook-kind": "slack" },
        receivedAt: new Date().toISOString(),
      };
      await expect(retryRouter.handleEvent(slackEv)).rejects.toThrow("transient send failure");
      expect(t.daemon.core.threadLinks.hasSeen(slackLink.id, "slack:C-RETRY:1700000901.000100")).toBe(false);
      const slackRetryRes = await retryRouter.handleEvent(slackEv);
      expect(slackRetryRes).toMatchObject({ route: "slack", deliveredLinks: 1 });
      expect(t.daemon.core.threadLinks.hasSeen(slackLink.id, "slack:C-RETRY:1700000901.000100")).toBe(true);

      failOnce = true;
      const genericEv = {
        seq: 4,
        id: "evt_generic_retry",
        dedupeKey: "gen-retry-1",
        topic: "linear.issue.updated",
        source: "webhook",
        webhookId: WEBHOOK,
        payload: { summary: "Retry generic event" },
        headers: {
          "x-helm-webhook-kind": "generic",
          "x-helm-link-kind": "linear_issue",
          "x-helm-external-id": "ENG-RETRY",
        },
        receivedAt: new Date().toISOString(),
      };
      await expect(retryRouter.handleEvent(genericEv)).rejects.toThrow("transient send failure");
      expect(t.daemon.core.threadLinks.hasSeen(genericLink.id, "wh:gen-retry-1")).toBe(false);
      const genericRetryRes = await retryRouter.handleEvent(genericEv);
      expect(genericRetryRes).toMatchObject({ route: "generic", deliveredLinks: 1 });
      expect(t.daemon.core.threadLinks.hasSeen(genericLink.id, "wh:gen-retry-1")).toBe(true);
    } finally {
      await t.stop();
    }
  });
});
