import { afterAll, describe, expect, test } from "bun:test";
import { DEFAULT_MAIN_AGENT_ID, type HubQueuedEvent } from "@helm/protocol";
import { HubClient, HUB_LAST_EVENT_SEQ_KEY } from "../hub/client";
import { HubEventRouter } from "../hub/event-router";
import { hmacSha256Hex } from "../util/crypto";
import { cleanupDirs, startDaemon, type TestDaemon } from "./helpers";
import { startHub } from "./hub-helper";

afterAll(cleanupDirs);

async function createAdminUser(hubUrl: string, adminKey: string, email: string): Promise<string> {
  const res = await fetch(`${hubUrl}/api/admin/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
    body: JSON.stringify({ email, role: "admin" }),
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { apiKey: { key: string } }).apiKey.key;
}

async function connectPodToHub(t: TestDaemon, hubUrl: string, apiKey: string) {
  t.daemon.secrets.set("hub_api_key", apiKey);
  const status = await t.rpc("hub.configure", {
    config: { url: hubUrl, apiKeyRef: "secret:hub_api_key", enabled: true },
  });
  expect(status.connected).toBe(true);
}

describe("Helm Hub durable event router & hub.webhooks.* RPCs", () => {
  test("hub.webhooks.* CRUD and end-to-end durable routing for GitHub (incl. PR merged), Slack, and Generic webhooks", async () => {
    const h = await startHub("member@example.com");
    const adminApiKey = await createAdminUser(h.hub.ctx.publicUrl, h.hub.adminKey, "admin@example.com");
    const t = await startDaemon({
      script: [{ text: "Handled Hub event." }],
      config: { slack: { botUserId: "UHELMBOT", ownerUserId: "UOWNER" } },
    });

    try {
      await connectPodToHub(t, h.hub.ctx.publicUrl, adminApiKey);
      const { core } = t.daemon;

      // 1. hub.webhooks.create / list / update / delete over daemon RPC.
      const ghCreated = await t.rpc("hub.webhooks.create", {
        name: "GitHub PRs",
        slug: "github-prs",
        kind: "github",
        scope: "shared",
        generateSecret: true,
      });
      expect(ghCreated.secret).toBeTruthy();
      expect(ghCreated.source).toMatchObject({
        slug: "github-prs",
        kind: "github",
        scope: "shared",
        hasSecret: true,
        enabled: true,
        webhookUrl: `${h.hub.ctx.publicUrl}/webhooks/github-prs`,
      });

      const slackCreated = await t.rpc("hub.webhooks.create", {
        name: "Slack Team",
        slug: "slack-team",
        kind: "slack",
        scope: "shared",
        generateSecret: true,
      });
      expect(slackCreated.secret).toBeTruthy();

      const linearCreated = await t.rpc("hub.webhooks.create", {
        name: "Linear Issues",
        slug: "linear-hook",
        kind: "generic",
        scope: "personal",
        linkKind: "linear_issue",
        externalIdPath: "data.identifier",
        generateSecret: true,
      });
      expect(linearCreated.secret).toBeTruthy();

      const tempSource = await t.rpc("hub.webhooks.create", {
        name: "Temp Hook",
        slug: "temp-hook",
        kind: "generic",
        scope: "personal",
      });

      const listed = await t.rpc("hub.webhooks.list", {});
      expect(listed.sources).toHaveLength(4);
      // Secrets are never returned by list.
      expect(JSON.stringify(listed)).not.toContain(ghCreated.secret);

      const patched = await t.rpc("hub.webhooks.update", {
        id: tempSource.source.id,
        enabled: false,
        name: "Temp Disabled",
      });
      expect(patched.source).toMatchObject({ name: "Temp Disabled", enabled: false });

      expect(await t.rpc("hub.webhooks.delete", { id: tempSource.source.id })).toEqual({ deleted: true });
      expect(await t.rpc("hub.webhooks.delete", { id: tempSource.source.id })).toEqual({ deleted: false });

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

      // Also attach a webhook-slug watcher on a second chat AND add a create_task routing rule for EventBus.
      const slugChat = core.createThread({
        roleId: DEFAULT_MAIN_AGENT_ID,
        kind: "side_chat",
        title: "All Linear events",
      });
      core.attachThreadLink({
        threadId: slugChat.id,
        kind: "webhook",
        externalId: "linear-hook",
        watchEnabled: true,
      });
      await t.rpc("routing.rules.upsert", {
        rule: {
          name: "Linear P0 rule",
          source: "webhook",
          matchPattern: "linear-hook:*P0*",
          targetRoleId: DEFAULT_MAIN_AGENT_ID,
          action: "create_task",
          priority: 100,
        },
      });

      // 3. Send signed webhooks to Hub while pod has NOT polled yet!
      const postGh = async (event: string, delivery: string, payload: unknown) => {
        const body = JSON.stringify(payload);
        const res = await fetch(ghCreated.source.webhookUrl, {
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
        const res = await fetch(slackCreated.source.webhookUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": ts,
            "x-slack-signature": `v0=${hmacSha256Hex(slackCreated.secret, `v0:${ts}:${body}`)}`,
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
      const linearRes = await fetch(linearCreated.source.webhookUrl, {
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

      // Verify Generic webhook delivered to BOTH `(linear_issue, ENG-77)` chat AND `(webhook, linear-hook)` chat AND fired EventBus create_task rule!
      const linearMsgs = core.listThreadMessages(linearChat.id).items.filter((m) => m.authorId === "hub-webhook:linear-hook");
      expect(linearMsgs).toHaveLength(1);
      expect(linearMsgs[0]!.content).toContain("P0 regression on checkout");
      expect(linearMsgs[0]!.content).toContain("linear_issue: ENG-77");

      const slugMsgs = core.listThreadMessages(slugChat.id).items.filter((m) => m.authorId === "hub-webhook:linear-hook");
      expect(slugMsgs).toHaveLength(1);
      expect(slugMsgs[0]!.content).toContain("P0 regression on checkout");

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

  test("shared Hub event claims deduplicate across two pods; transient failure releases claim and does NOT advance cursor", async () => {
    const h = await startHub("pod1@example.com");
    const adminApiKey = await createAdminUser(h.hub.ctx.publicUrl, h.hub.adminKey, "admin@example.com");
    const podA = await startDaemon({ script: [{ text: "ok A" }] });
    const podB = await startDaemon({ script: [{ text: "ok B" }] });

    try {
      await connectPodToHub(podA, h.hub.ctx.publicUrl, adminApiKey);
      await connectPodToHub(podB, h.hub.ctx.publicUrl, h.memberKey);

      const src = await podA.rpc("hub.webhooks.create", {
        name: "Shared GitHub",
        slug: "shared-gh",
        kind: "github",
        scope: "shared",
        generateSecret: true,
      });

      // Attach same PR link on BOTH pods so if both processed the shared event, both would post.
      const chatA = podA.daemon.core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "PR 12" });
      podA.daemon.core.attachThreadLink({ threadId: chatA.id, kind: "github_pr", externalId: "acme/app#12", watchEnabled: true });
      const chatB = podB.daemon.core.createThread({ roleId: DEFAULT_MAIN_AGENT_ID, kind: "side_chat", title: "PR 12" });
      podB.daemon.core.attachThreadLink({ threadId: chatB.id, kind: "github_pr", externalId: "acme/app#12", watchEnabled: true });

      const payload = {
        action: "created",
        repository: { full_name: "acme/app" },
        sender: { login: "alice" },
        issue: { number: 12, pull_request: {} },
        comment: { id: 1201, body: "Shared PR comment", user: { login: "alice" } },
      };
      const raw = JSON.stringify(payload);
      const ingest = await fetch(src.source.webhookUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": "issue_comment",
          "x-github-delivery": "shared-d-1",
          "x-hub-signature-256": `sha256=${hmacSha256Hex(src.secret, raw)}`,
        },
        body: raw,
      });
      expect(ingest.status).toBe(202);

      // Inject a transient failure on podA's first handling attempt!
      const origHandle = podA.daemon.github.handleParsedEvent.bind(podA.daemon.github);
      let failOnce = true;
      (podA.daemon.github as any).handleParsedEvent = (...args: Parameters<typeof origHandle>) => {
        if (failOnce) {
          failOnce = false;
          throw new Error("transient sqlite busy");
        }
        return origHandle(...args);
      };

      // Pod A polls -> claims `hub:github` -> fails transiently -> releases claim -> does NOT advance lastEventSeq!
      const failedPoll = await podA.daemon.hubClient.pollEvents();
      expect(failedPoll).toBe(0);
      expect(podA.daemon.core.settings.get<number>(HUB_LAST_EVENT_SEQ_KEY, 0)).toBe(0);
      expect(podA.daemon.core.listThreadMessages(chatA.id).items).toHaveLength(0);

      // Because podA released its claim on transient failure, podB CAN now claim & process the shared event!
      const podBPoll = await podB.daemon.hubClient.pollEvents();
      expect(podBPoll).toBe(1);
      expect(podB.daemon.core.listThreadMessages(chatB.id).items.filter((m) => m.authorId === "github-pr-watcher")).toHaveLength(1);

      // When podA retries, the claim is now held by podB -> podA skips cleanly and advances its cursor without double-delivering!
      const podARetry = await podA.daemon.hubClient.pollEvents();
      expect(podARetry).toBe(1);
      expect(podA.daemon.core.settings.get<number>(HUB_LAST_EVENT_SEQ_KEY, 0)).toBeGreaterThan(0);
      expect(podA.daemon.core.listThreadMessages(chatA.id).items.filter((m) => m.authorId === "github-pr-watcher")).toHaveLength(0);

      for (const run of [...podA.daemon.core.listActiveRuns(), ...podB.daemon.core.listActiveRuns()]) {
        await (podA.daemon.core.runs.get(run.id) ? podA : podB).daemon.runtime.waitForRun(run.id);
      }
    } finally {
      await podA.stop();
      await podB.stop();
      await h.stop();
    }
  });

  test("HubClient.pollOnce stops advancing lastSeq on the failing event while still acking earlier successful events in the batch", async () => {
    const t = await startDaemon();
    try {
      const { core } = t.daemon;
      const acks: number[] = [];
      const events: HubQueuedEvent[] = [
        { seq: 10, id: "evt_10", topic: "custom.ok", source: "demo", scope: "personal", payload: {}, headers: {}, receivedAt: "2026-12-26T00:00:00Z" },
        { seq: 11, id: "evt_11", topic: "custom.boom", source: "demo", scope: "personal", payload: {}, headers: {}, receivedAt: "2026-12-26T00:01:00Z" },
        { seq: 12, id: "evt_12", topic: "custom.later", source: "demo", scope: "personal", payload: {}, headers: {}, receivedAt: "2026-12-26T00:02:00Z" },
      ];
      let fail11 = true;
      const handled: string[] = [];

      const mockFetch = (async (url: string | URL | Request, init?: RequestInit) => {
        const u = new URL(String(url));
        if (u.pathname === "/api/me") {
          return new Response(
            JSON.stringify({
              userId: "u1",
              email: "a@b.c",
              name: "A",
              role: "member",
              webhookToken: "wt",
              webhookBaseUrl: "https://hub.test/hooks/wt",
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
        secrets: { resolveRef: () => "hk_test" },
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

  test("HubEventRouter unit: releases claim when handler throws and skips unhandled /hooks/* events cleanly", async () => {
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
          scope: "shared",
          payload: {},
          headers: { "x-github-event": "issue_comment" },
          receivedAt: "2026-12-26T00:00:00Z",
        }),
      ).rejects.toThrow("db locked");
      expect(released).toEqual([{ eventId: "evt_fail", key: "hub:github" }]);

      // Legacy `/hooks/*` event with no webhook-source headers returns unhandled cleanly.
      const res = await router.handleEvent({
        seq: 2,
        id: "evt_legacy",
        topic: "noscrubs.scrubber.deactivated",
        source: "noscrubs",
        scope: "personal",
        payload: { scrubberId: "s1" },
        headers: {},
        receivedAt: "2026-12-26T00:00:00Z",
      });
      expect(res).toEqual({ route: "unhandled" });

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
        scope: "shared" as const,
        payload: {
          type: "event_callback",
          team_id: "T1",
          event_id: "EvRetry1",
          event: { type: "message", user: "U1", text: "Retry me", channel: "C-RETRY", ts: "1700000901.000100", thread_ts: "1700000900.000100" },
        },
        headers: { "x-helm-webhook-kind": "slack" },
        receivedAt: "2026-12-26T00:00:00Z",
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
        scope: "shared" as const,
        payload: { summary: "Retry generic event" },
        headers: {
          "x-helm-webhook-kind": "generic",
          "x-helm-webhook-slug": "linear-hook",
          "x-helm-link-kind": "linear_issue",
          "x-helm-external-id": "ENG-RETRY",
        },
        receivedAt: "2026-12-26T00:00:00Z",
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
