import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { HubQueuedEventSchema } from "@helm/protocol";
import { renderDashboardHtml } from "../dashboard";
import { HUB_MIGRATIONS, HubStore, toPublicWebhookSource } from "../db";
import { extractDotPath, slugifyWebhookName } from "../routes/webhooks";
import { createHubServer, type HubServer } from "../server";
import { call, createUser } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeHub(opts: Partial<Parameters<typeof createHubServer>[0]> = {}): HubServer {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-webhooks-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const hub = createHubServer({
    dataDir,
    publicUrl: "https://hub.example.test",
    env: {},
    log: () => {},
    ...opts,
  });
  cleanups.push(() => hub.close());
  return hub;
}

const hmacHex = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");

const githubSig = (secret: string, body: string) => `sha256=${hmacHex(secret, body)}`;

const slackSig = (secret: string, ts: number, body: string) =>
  `v0=${createHmac("sha256", secret).update(`v0:${ts}:${body}`).digest("hex")}`;

describe("hub migration v7 -> v8 (webhook sources + event source_id)", () => {
  test("upgrades an existing v7 database cleanly while preserving prior events", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-hub-v8-mig-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "hub.db");

    const raw = new Database(dbPath, { create: true });
    raw.exec("PRAGMA synchronous = OFF");
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 7)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 7");

    const ts = "2026-12-25T10:00:00.000Z";
    raw.run(
      `INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, disabled, created_at, updated_at)
       VALUES ('usr_v7', 'v7@example.com', 'V7 User', 'member', 'wh_v7', '[]', 0, ?, ?)`,
      [ts, ts],
    );
    raw.run(
      `INSERT INTO hub_events (id, user_id, scope, topic, source, payload_json, headers_json, received_at)
       VALUES ('evt_v7', 'usr_v7', 'personal', 'legacy.topic', 'webhook', '{"ok":true}', '{}', ?)`,
      [ts],
    );
    raw.close();

    const store = new HubStore(dbPath);
    cleanups.push(() => store.close());

    const version = (store.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    expect(version).toBe(HUB_MIGRATIONS.at(-1)!.version);

    const whCols = (store.raw.query("PRAGMA table_info(hub_webhook_sources)").all() as { name: string }[]).map((c) => c.name);
    expect(whCols).toEqual(
      expect.arrayContaining([
        "id",
        "slug",
        "name",
        "kind",
        "scope",
        "user_id",
        "secret",
        "signature_header",
        "default_topic",
        "link_kind",
        "external_id_path",
        "enabled",
        "created_at",
        "updated_at",
      ]),
    );

    const evCols = (store.raw.query("PRAGMA table_info(hub_events)").all() as { name: string }[]).map((c) => c.name);
    expect(evCols).toContain("source_id");

    const prior = store.getEvent("evt_v7");
    expect(prior).toMatchObject({ id: "evt_v7", topic: "legacy.topic", sourceId: null });
  });
});

describe("webhook source helpers & HubStore CRUD", () => {
  test("slugifyWebhookName produces valid slugs and extractDotPath blocks prototype traversal", () => {
    expect(slugifyWebhookName("GitHub Repo PRs!")).toBe("github-repo-prs");
    expect(slugifyWebhookName("  My_Slack--Events  ")).toBe("my_slack-events");
    expect(slugifyWebhookName("!!!")).toBe("wh");
    expect(slugifyWebhookName("a")).toMatch(/^a-[a-f0-9]{6}$/);

    const sample = { issue: { identifier: "ENG-42", count: 7 }, data: { id: "abc_123" } };
    expect(extractDotPath(sample, "issue.identifier")).toBe("ENG-42");
    expect(extractDotPath(sample, "issue.count")).toBe("7");
    expect(extractDotPath(sample, "data.id")).toBe("abc_123");
    expect(extractDotPath(sample, "missing.path")).toBeNull();
    expect(extractDotPath(sample, "__proto__.toString")).toBeNull();
    expect(extractDotPath(sample, "issue.constructor.name")).toBeNull();
    expect(extractDotPath(sample, "prototype.polluted")).toBeNull();
    expect(extractDotPath(sample, "toString")).toBeNull();
  });

  test("toPublicWebhookSource never exposes raw secret", () => {
    const hub = makeHub();
    const src = hub.store.createWebhookSource({
      slug: "gh-main",
      name: "GitHub Main",
      kind: "github",
      scope: "shared",
      secret: "super-secret-value",
    });
    const dto = toPublicWebhookSource(src, "https://hub.example.test/");
    expect(dto.hasSecret).toBe(true);
    expect(dto.webhookUrl).toBe("https://hub.example.test/webhooks/gh-main");
    expect("secret" in dto).toBe(false);
    expect(JSON.stringify(dto)).not.toContain("super-secret-value");
  });
});

describe("webhook sources CRUD API (/api/webhook-sources)", () => {
  test("creates, lists, updates, deletes with scoping, admin checks, and one-time secret reveal", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@example.com", { role: "member" });
    const bob = await createUser(hub, "bob@example.com", { role: "member" });
    const carolAdmin = await createUser(hub, "carol@example.com", { role: "admin" });

    // Unauthenticated rejected.
    expect((await call(hub, "GET", "/api/webhook-sources")).status).toBe(401);

    // Non-admin cannot create shared source.
    const deniedShared = await call(hub, "POST", "/api/webhook-sources", {
      key: alice.key,
      body: { name: "Org GitHub", kind: "github", scope: "shared" },
    });
    expect(deniedShared.status).toBe(403);

    // Bootstrap admin key cannot create personal source (no user identity).
    const deniedPersonal = await call(hub, "POST", "/api/webhook-sources", {
      key: hub.adminKey,
      body: { name: "Bootstrap Personal", kind: "generic", scope: "personal" },
    });
    expect(deniedPersonal.status).toBe(403);

    // Admin creates a shared GitHub source with auto-slug and auto-generated secret.
    const createGh = await call(hub, "POST", "/api/webhook-sources", {
      key: hub.adminKey,
      body: { name: "Org GitHub PRs", kind: "github", scope: "shared", generateSecret: true },
    });
    expect(createGh.status).toBe(201);
    expect(createGh.json.source).toMatchObject({
      slug: "org-github-prs",
      name: "Org GitHub PRs",
      kind: "github",
      scope: "shared",
      hasSecret: true,
      enabled: true,
      webhookUrl: "https://hub.example.test/webhooks/org-github-prs",
    });
    expect(createGh.json.source.secret).toBeUndefined();
    expect(typeof createGh.json.secret).toBe("string");
    expect((createGh.json.secret as string).length).toBeGreaterThan(20);
    const ghSecret = createGh.json.secret as string;
    const ghId = createGh.json.source.id as string;

    // Duplicate explicit slug returns 409; invalid slug returns 400.
    expect(
      (
        await call(hub, "POST", "/api/webhook-sources", {
          key: hub.adminKey,
          body: { name: "Dup", slug: "org-github-prs", kind: "github", scope: "shared" },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(hub, "POST", "/api/webhook-sources", {
          key: alice.key,
          body: { name: "Bad", slug: "x", kind: "generic" },
        })
      ).status,
    ).toBe(400);

    // Prototype-pollution externalIdPath is rejected at creation time.
    expect(
      (
        await call(hub, "POST", "/api/webhook-sources", {
          key: alice.key,
          body: { name: "Bad Path", kind: "generic", externalIdPath: "data.__proto__.polluted" },
        })
      ).status,
    ).toBe(400);

    // Alice creates a personal Generic source with explicit secret.
    const createAlice = await call(hub, "POST", "/api/webhook-sources", {
      key: alice.key,
      body: {
        name: "Alice Linear",
        slug: "alice-linear",
        kind: "generic",
        secret: "lin_secret_123",
        signatureHeader: "X-Linear-Signature",
        defaultTopic: "linear.issue",
        linkKind: "linear_issue",
        externalIdPath: "data.identifier",
      },
    });
    expect(createAlice.status).toBe(201);
    expect(createAlice.json.secret).toBe("lin_secret_123");
    expect(createAlice.json.source).toMatchObject({
      slug: "alice-linear",
      scope: "personal",
      userId: alice.userId,
      hasSecret: true,
      signatureHeader: "x-linear-signature",
      defaultTopic: "linear.issue",
      linkKind: "linear_issue",
      externalIdPath: "data.identifier",
    });
    const aliceSourceId = createAlice.json.source.id as string;

    // Visibility: Alice sees shared + hers; Bob sees shared only; Admin sees all; NEVER leaks secret.
    const listAlice = await call(hub, "GET", "/api/webhook-sources", { key: alice.key });
    expect(listAlice.status).toBe(200);
    expect(listAlice.json.sources.map((s: { slug: string }) => s.slug).sort()).toEqual(["alice-linear", "org-github-prs"]);
    expect(listAlice.text).not.toContain(ghSecret);
    expect(listAlice.text).not.toContain("lin_secret_123");

    const listBob = await call(hub, "GET", "/api/webhook-sources", { key: bob.key });
    expect(listBob.json.sources.map((s: { slug: string }) => s.slug)).toEqual(["org-github-prs"]);

    const listAdmin = await call(hub, "GET", "/api/webhook-sources", { key: carolAdmin.key });
    expect(listAdmin.json.sources.map((s: { slug: string }) => s.slug).sort()).toEqual(["alice-linear", "org-github-prs"]);

    // Permissions on PATCH / DELETE: Bob cannot modify Alice's personal or shared sources.
    expect((await call(hub, "PATCH", `/api/webhook-sources/${aliceSourceId}`, { key: bob.key, body: { name: "Hacked" } })).status).toBe(403);
    expect((await call(hub, "PATCH", `/api/webhook-sources/${ghId}`, { key: bob.key, body: { enabled: false } })).status).toBe(403);
    expect((await call(hub, "DELETE", `/api/webhook-sources/${aliceSourceId}`, { key: bob.key })).status).toBe(403);

    // Owner can PATCH her own source; secret is never echoed back.
    const patchAlice = await call(hub, "PATCH", `/api/webhook-sources/${aliceSourceId}`, {
      key: alice.key,
      body: { name: "Alice Linear v2", enabled: false, secret: "lin_rotated_456", defaultTopic: "linear.v2" },
    });
    expect(patchAlice.status).toBe(200);
    expect(patchAlice.json.source).toMatchObject({ name: "Alice Linear v2", enabled: false, hasSecret: true, defaultTopic: "linear.v2" });
    expect(patchAlice.text).not.toContain("lin_rotated_456");

    // Clearing secret sets hasSecret: false.
    const clearSecret = await call(hub, "PATCH", `/api/webhook-sources/${aliceSourceId}`, {
      key: alice.key,
      body: { secret: null },
    });
    expect(clearSecret.status).toBe(200);
    expect(clearSecret.json.source.hasSecret).toBe(false);

    // Owner deletes her source; admin deletes shared source.
    expect((await call(hub, "DELETE", `/api/webhook-sources/${aliceSourceId}`, { key: alice.key })).status).toBe(200);
    expect((await call(hub, "DELETE", `/api/webhook-sources/${aliceSourceId}`, { key: alice.key })).status).toBe(404);
    expect((await call(hub, "DELETE", `/api/webhook-sources/${ghId}`, { key: carolAdmin.key })).status).toBe(200);
  });
});

describe("public durable webhook ingress (POST /webhooks/:slug)", () => {
  test("GitHub: HMAC verification, ping, PR merged topic, comments/reviews externalId, dedupe, and offline durability", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@example.com");

    const created = await call(hub, "POST", "/api/webhook-sources", {
      key: hub.adminKey,
      body: { name: "GitHub Main", slug: "gh-main", kind: "github", scope: "shared", secret: "gh_secret_abc" },
    });
    expect(created.status).toBe(201);
    const sourceId = created.json.source.id as string;

    // Unknown slug -> 404.
    expect((await call(hub, "POST", "/webhooks/nonexistent", { body: {} })).status).toBe(404);

    // Missing or bad signature -> 401 (even for ping).
    expect(
      (
        await call(hub, "POST", "/webhooks/gh-main", {
          body: JSON.stringify({ zen: "Keep it logically awesome." }),
          headers: { "content-type": "application/json", "x-github-event": "ping" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await call(hub, "POST", "/webhooks/gh-main", {
          body: JSON.stringify({ zen: "Keep it logically awesome." }),
          headers: {
            "content-type": "application/json",
            "x-github-event": "ping",
            "x-hub-signature-256": "sha256=deadbeef",
          },
        })
      ).status,
    ).toBe(401);

    // Signed ping returns 200 { ok: true, pong: true } and does NOT enqueue noise.
    const pingBody = JSON.stringify({ zen: "Design for failure.", hook_id: 1 });
    const ping = await call(hub, "POST", "/webhooks/gh-main", {
      body: pingBody,
      headers: {
        "content-type": "application/json",
        "x-github-event": "ping",
        "x-github-delivery": "deliv-ping",
        "x-hub-signature-256": githubSig("gh_secret_abc", pingBody),
      },
    });
    expect(ping.status).toBe(200);
    expect(ping.json).toEqual({ ok: true, pong: true });
    expect(hub.store.countEvents()).toBe(0);

    // PR merged -> topic "github.pull_request.merged" + PR externalId.
    const mergedBody = JSON.stringify({
      action: "closed",
      repository: { full_name: "acme/helm" },
      pull_request: { number: 42, merged: true, title: "Ship durable webhooks" },
    });
    const merged = await call(hub, "POST", "/webhooks/gh-main", {
      body: mergedBody,
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-merge-42",
        "x-hub-signature-256": githubSig("gh_secret_abc", mergedBody),
      },
    });
    expect(merged.status).toBe(202);
    expect(merged.json).toMatchObject({ ok: true, queued: true, deduped: false });
    const mergedEventId = merged.json.eventId as string;

    // Duplicate delivery collapses with deduped: true and same eventId.
    const mergedDup = await call(hub, "POST", "/webhooks/gh-main", {
      body: mergedBody,
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-merge-42",
        "x-hub-signature-256": githubSig("gh_secret_abc", mergedBody),
      },
    });
    expect(mergedDup.status).toBe(202);
    expect(mergedDup.json).toMatchObject({ ok: true, queued: true, deduped: true, eventId: mergedEventId });

    // PR closed WITHOUT merge -> topic "github.pull_request.closed".
    const closedBody = JSON.stringify({
      action: "closed",
      repository: { full_name: "acme/helm" },
      pull_request: { number: 43, merged: false },
    });
    const closed = await call(hub, "POST", "/webhooks/gh-main", {
      body: closedBody,
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-close-43",
        "x-hub-signature-256": githubSig("gh_secret_abc", closedBody),
      },
    });
    expect(closed.status).toBe(202);

    // PR issue_comment.created extracts externalId via issue.pull_request + issue.number.
    const commentBody = JSON.stringify({
      action: "created",
      repository: { full_name: "acme/helm" },
      issue: { number: 99, pull_request: { url: "https://api.github.com/repos/acme/helm/pulls/99" } },
      comment: { id: 501, body: "LGTM!" },
    });
    const comment = await call(hub, "POST", "/webhooks/gh-main", {
      body: commentBody,
      headers: {
        "content-type": "application/json",
        "x-github-event": "issue_comment",
        "x-github-delivery": "deliv-comment-501",
        "x-hub-signature-256": githubSig("gh_secret_abc", commentBody),
      },
    });
    expect(comment.status).toBe(202);

    // pull_request_review.submitted and pull_request_review_comment.created.
    const reviewBody = JSON.stringify({
      action: "submitted",
      repository: { full_name: "acme/helm" },
      pull_request: { number: 99 },
      review: { id: 777, state: "approved" },
    });
    await call(hub, "POST", "/webhooks/gh-main", {
      body: reviewBody,
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request_review",
        "x-github-delivery": "deliv-review-777",
        "x-hub-signature-256": githubSig("gh_secret_abc", reviewBody),
      },
    });

    // Pod comes online later and polls all 4 queued events in order!
    const polled = await call(hub, "GET", "/api/events/poll?deviceId=alice-mac&afterSeq=0", { key: alice.key });
    expect(polled.status).toBe(200);
    const events = polled.json.events.map((e: unknown) => HubQueuedEventSchema.parse(e));
    expect(events).toHaveLength(4);

    expect(events[0]).toMatchObject({
      id: mergedEventId,
      topic: "github.pull_request.merged",
      source: "github",
      scope: "shared",
      dedupeKey: "deliv-merge-42",
    });
    expect(events[0].headers).toMatchObject({
      "x-helm-webhook-slug": "gh-main",
      "x-helm-webhook-kind": "github",
      "x-helm-link-kind": "github_pr",
      "x-helm-external-id": "acme/helm#42",
      "x-github-event": "pull_request",
      "x-github-delivery": "deliv-merge-42",
    });
    expect(hub.store.getEvent(mergedEventId)?.sourceId).toBe(sourceId);

    expect(events[1].topic).toBe("github.pull_request.closed");
    expect(events[2].topic).toBe("github.issue_comment.created");
    expect(events[2].headers["x-helm-external-id"]).toBe("acme/helm#99");
    expect(events[3].topic).toBe("github.pull_request_review.submitted");
    expect(events[3].headers["x-helm-external-id"]).toBe("acme/helm#99");

    // Disabling the source causes subsequent deliveries to return 404.
    await call(hub, "PATCH", `/api/webhook-sources/${sourceId}`, { key: hub.adminKey, body: { enabled: false } });
    expect(
      (
        await call(hub, "POST", "/webhooks/gh-main", {
          body: pingBody,
          headers: { "content-type": "application/json", "x-github-event": "ping", "x-hub-signature-256": githubSig("gh_secret_abc", pingBody) },
        })
      ).status,
    ).toBe(404);
  });

  test("Slack: v0 HMAC + timestamp replay window, instant url_verification, and durable event_callback queueing", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@example.com");

    const created = await call(hub, "POST", "/api/webhook-sources", {
      key: hub.adminKey,
      body: { name: "Slack Events", slug: "slack-main", kind: "slack", scope: "shared", secret: "slack_signing_secret" },
    });
    expect(created.status).toBe(201);
    const sourceId = created.json.source.id as string;

    const nowSec = Math.floor(Date.now() / 1000);
    const challengeBody = JSON.stringify({ type: "url_verification", token: "tok", challenge: "challenge_xyz_123" });

    // Stale timestamp (> 5 min old) rejected with 401.
    const staleTs = nowSec - 400;
    expect(
      (
        await call(hub, "POST", "/webhooks/slack-main", {
          body: challengeBody,
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": String(staleTs),
            "x-slack-signature": slackSig("slack_signing_secret", staleTs, challengeBody),
          },
        })
      ).status,
    ).toBe(401);

    // Invalid signature rejected with 401.
    expect(
      (
        await call(hub, "POST", "/webhooks/slack-main", {
          body: challengeBody,
          headers: {
            "content-type": "application/json",
            "x-slack-request-timestamp": String(nowSec),
            "x-slack-signature": "v0=badbadbad",
          },
        })
      ).status,
    ).toBe(401);

    // Valid url_verification responds 200 { challenge } immediately without queueing.
    const verifyRes = await call(hub, "POST", "/webhooks/slack-main", {
      body: challengeBody,
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": slackSig("slack_signing_secret", nowSec, challengeBody),
      },
    });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.json).toEqual({ challenge: "challenge_xyz_123" });
    expect(hub.store.countEvents()).toBe(0);

    // Valid event_callback returns 200 immediately, queues durably with channel:thread_ts and event_id dedupe.
    const evBody = JSON.stringify({
      type: "event_callback",
      event_id: "Ev012345",
      event: {
        type: "app_mention",
        channel: "C12345",
        thread_ts: "1700000000.000100",
        ts: "1700000005.000200",
        text: "<@U_BOT> please check PR #42",
      },
    });
    const evRes = await call(hub, "POST", "/webhooks/slack-main", {
      body: evBody,
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": slackSig("slack_signing_secret", nowSec, evBody),
      },
    });
    expect(evRes.status).toBe(200);
    expect(evRes.json).toMatchObject({ ok: true, queued: true, deduped: false });

    // Retry with same event_id collapses.
    const evDup = await call(hub, "POST", "/webhooks/slack-main", {
      body: evBody,
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": slackSig("slack_signing_secret", nowSec, evBody),
      },
    });
    expect(evDup.status).toBe(200);
    expect(evDup.json).toMatchObject({ ok: true, queued: true, deduped: true, eventId: evRes.json.eventId });

    // Top-level message without thread_ts uses ts.
    const msgBody = JSON.stringify({
      type: "event_callback",
      event_id: "Ev012346",
      event: { type: "message", channel: "C999", ts: "1700000100.000500", text: "hi" },
    });
    await call(hub, "POST", "/webhooks/slack-main", {
      body: msgBody,
      headers: {
        "content-type": "application/json",
        "x-slack-request-timestamp": String(nowSec),
        "x-slack-signature": slackSig("slack_signing_secret", nowSec, msgBody),
      },
    });

    const polled = await call(hub, "GET", "/api/events/poll?deviceId=alice-mac", { key: alice.key });
    expect(polled.json.events).toHaveLength(2);
    expect(polled.json.events[0]).toMatchObject({
      topic: "slack.app_mention",
      source: "slack",
      dedupeKey: "Ev012345",
    });
    expect(polled.json.events[0].headers).toMatchObject({
      "x-helm-webhook-slug": "slack-main",
      "x-helm-webhook-kind": "slack",
      "x-helm-link-kind": "slack_thread",
      "x-helm-external-id": "C12345:1700000000.000100",
    });
    expect(hub.store.getEvent(evRes.json.eventId)?.sourceId).toBe(sourceId);
    expect(polled.json.events[1].headers["x-helm-external-id"]).toBe("C999:1700000100.000500");
  });

  test("Generic: Bearer & HMAC auth, subpath topics, externalIdPath extraction, non-JSON raw fallback, and 413 cap", async () => {
    const hub = makeHub({ maxWebhookBytes: 512 });
    const alice = await createUser(hub, "alice@example.com");

    const created = await call(hub, "POST", "/api/webhook-sources", {
      key: alice.key,
      body: {
        name: "Linear Issues",
        slug: "linear-issues",
        kind: "generic",
        secret: "gen_secret_789",
        signatureHeader: "x-linear-sig",
        defaultTopic: "linear",
        linkKind: "linear_issue",
        externalIdPath: "issue.identifier",
      },
    });
    expect(created.status).toBe(201);

    const payload1 = JSON.stringify({ action: "update", issue: { identifier: "ENG-101", title: "Fix bug" } });

    // Rejected without Bearer or valid HMAC.
    expect((await call(hub, "POST", "/webhooks/linear-issues", { body: payload1, headers: { "content-type": "application/json" } })).status).toBe(401);
    expect(
      (
        await call(hub, "POST", "/webhooks/linear-issues", {
          body: payload1,
          headers: { "content-type": "application/json", authorization: "Bearer wrong" },
        })
      ).status,
    ).toBe(401);

    // Accepted with Bearer secret (and Authorization header is NOT stored in event headers).
    const rBearer = await call(hub, "POST", "/webhooks/linear-issues", {
      body: payload1,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer gen_secret_789",
        "idempotency-key": "lin-delivery-1",
      },
    });
    expect(rBearer.status).toBe(202);
    expect(rBearer.json).toMatchObject({ ok: true, queued: true, deduped: false });

    // Accepted with raw HMAC in custom signatureHeader + subpath topic.
    const payload2 = JSON.stringify({ issue: { identifier: "ENG-202" } });
    const rRawHmac = await call(hub, "POST", "/webhooks/linear-issues/issue/created", {
      body: payload2,
      headers: {
        "content-type": "application/json",
        "x-linear-sig": hmacHex("gen_secret_789", payload2),
        "x-delivery-id": "lin-delivery-2",
      },
    });
    expect(rRawHmac.status).toBe(202);

    // Accepted with sha256= HMAC prefix + non-JSON body fallback.
    const rawBody = "plain text build finished";
    const rPlain = await call(hub, "POST", "/webhooks/linear-issues", {
      body: rawBody,
      headers: {
        "content-type": "text/plain",
        "x-linear-sig": `sha256=${hmacHex("gen_secret_789", rawBody)}`,
      },
    });
    expect(rPlain.status).toBe(202);

    // Oversized body rejected with 413.
    const bigBody = JSON.stringify({ pad: "x".repeat(1000) });
    expect(
      (
        await call(hub, "POST", "/webhooks/linear-issues", {
          body: bigBody,
          headers: { "content-type": "application/json", authorization: "Bearer gen_secret_789" },
        })
      ).status,
    ).toBe(413);

    // Unsigned generic source with default fallback topic `webhook.<slug>` and default linkKind `webhook`.
    await call(hub, "POST", "/api/webhook-sources", {
      key: alice.key,
      body: { name: "Build Alerts", slug: "build-alerts", kind: "generic" },
    });
    const rUnsigned = await call(hub, "POST", "/webhooks/build-alerts", { body: { status: "green" } });
    expect(rUnsigned.status).toBe(202);

    // Poll Alice's events and verify headers, topics, externalIds, and no leaked secrets.
    const polled = await call(hub, "GET", "/api/events/poll?deviceId=alice-dev", { key: alice.key });
    expect(polled.json.events).toHaveLength(4);

    expect(polled.json.events[0]).toMatchObject({
      topic: "linear",
      source: "linear-issues",
      scope: "personal",
      dedupeKey: "lin-delivery-1",
    });
    expect(polled.json.events[0].headers).toMatchObject({
      "x-helm-webhook-slug": "linear-issues",
      "x-helm-webhook-kind": "generic",
      "x-helm-link-kind": "linear_issue",
      "x-helm-external-id": "ENG-101",
    });
    expect(polled.json.events[0].headers.authorization).toBeUndefined();

    expect(polled.json.events[1].topic).toBe("linear.issue.created");
    expect(polled.json.events[1].headers["x-helm-external-id"]).toBe("ENG-202");
    expect(polled.json.events[1].dedupeKey).toBe("lin-delivery-2");

    expect(polled.json.events[2].payload).toEqual({ raw: rawBody });
    expect(polled.json.events[2].headers["x-helm-external-id"]).toBe("linear-issues");

    expect(polled.json.events[3].topic).toBe("webhook.build-alerts");
    expect(polled.json.events[3].headers).toMatchObject({
      "x-helm-webhook-slug": "build-alerts",
      "x-helm-webhook-kind": "generic",
      "x-helm-link-kind": "webhook",
      "x-helm-external-id": "build-alerts",
    });
  });

  test("claim release allows failover on transient pod error while keeping /hooks/* backward compatible", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");

    await call(hub, "POST", "/api/webhook-sources", {
      key: hub.adminKey,
      body: { name: "Shared Alerts", slug: "shared-alerts", kind: "generic", scope: "shared" },
    });
    const queued = await call(hub, "POST", "/webhooks/shared-alerts", { body: { alert: "disk_full" } });
    expect(queued.status).toBe(202);
    const eventId = queued.json.eventId as string;

    // Alice claims; Bob loses claim.
    const c1 = await call(hub, "POST", `/api/events/${eventId}/claim`, {
      key: alice.key,
      body: { automationId: "hub:webhook:shared-alerts", deviceId: "alice-laptop" },
    });
    expect(c1.json).toEqual({ claimed: true, claimedBy: "alice-laptop" });

    const c2 = await call(hub, "POST", `/api/events/${eventId}/claim`, {
      key: bob.key,
      body: { automationId: "hub:webhook:shared-alerts", deviceId: "bob-laptop" },
    });
    expect(c2.json).toEqual({ claimed: false, claimedBy: "alice-laptop" });

    // Bob cannot release Alice's claim.
    const bobRelease = await call(hub, "POST", `/api/events/${eventId}/release`, {
      key: bob.key,
      body: { automationId: "hub:webhook:shared-alerts", deviceId: "bob-laptop" },
    });
    expect(bobRelease.status).toBe(200);
    expect(bobRelease.json).toEqual({ ok: true, released: false });

    // Alice releases her own claim after a transient failure.
    const aliceRelease = await call(hub, "POST", `/api/events/${eventId}/release`, {
      key: alice.key,
      body: { automationId: "hub:webhook:shared-alerts", deviceId: "alice-laptop" },
    });
    expect(aliceRelease.status).toBe(200);
    expect(aliceRelease.json).toEqual({ ok: true, released: true });

    // Now Bob can claim and process the event!
    const c3 = await call(hub, "POST", `/api/events/${eventId}/claim`, {
      key: bob.key,
      body: { automationId: "hub:webhook:shared-alerts", deviceId: "bob-laptop" },
    });
    expect(c3.json).toEqual({ claimed: true, claimedBy: "bob-laptop" });

    // Existing /hooks/* routes stay 100% intact.
    const legacy = await call(hub, "POST", `/hooks/org/${hub.orgHookToken}/legacy/test`, { body: { ok: true } });
    expect(legacy.status).toBe(202);
    expect(legacy.json).toMatchObject({ ok: true, topic: "legacy.test", scope: "shared" });
  });
});

describe("dashboard Webhooks panel runtime execution", () => {
  test("renders webhook sources, waiting/claimed badges, creates a source with one-time secret reveal, toggles and deletes cleanly", async () => {
    const hub = makeHub();
    const alice = await createUser(hub, "alice@example.com");

    // Seed one GitHub webhook source and two events (one unclaimed, one claimed).
    const seeded = await call(hub, "POST", "/api/webhook-sources", {
      key: hub.adminKey,
      body: { name: "Seeded GitHub", slug: "seeded-gh", kind: "github", scope: "shared", secret: "seed-secret-never-shown" },
    });
    const ev1 = await call(hub, "POST", "/webhooks/seeded-gh", {
      body: JSON.stringify({ action: "closed", repository: { full_name: "acme/app" }, pull_request: { number: 7, merged: true } }),
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": githubSig(
          "seed-secret-never-shown",
          JSON.stringify({ action: "closed", repository: { full_name: "acme/app" }, pull_request: { number: 7, merged: true } }),
        ),
      },
    });
    expect(ev1.status).toBe(202);

    const ev2 = await call(hub, "POST", "/webhooks/seeded-gh", {
      body: JSON.stringify({ action: "opened", repository: { full_name: "acme/app" }, pull_request: { number: 8, merged: false } }),
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-hub-signature-256": githubSig(
          "seed-secret-never-shown",
          JSON.stringify({ action: "opened", repository: { full_name: "acme/app" }, pull_request: { number: 8, merged: false } }),
        ),
      },
    });
    await call(hub, "POST", `/api/events/${ev2.json.eventId}/claim`, {
      key: alice.key,
      body: { automationId: "hub:github", deviceId: "alice-laptop" },
    });

    const html = renderDashboardHtml();
    expect(html).not.toContain("${");
    expect(html).not.toMatch(/\son(?:click|change|submit|input)=/i);

    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();

    const starterJson = /<script id="helm-starter-template"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";
    const schemaJson = /<script id="helm-template-schema"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";

    const viewEl = { id: "view", innerHTML: "", querySelectorAll: () => [] };
    const rootEl = { id: "app", innerHTML: "" };
    const toastEl = { id: "toast", textContent: "", classList: { add() {}, remove() {} } };
    const listeners: Record<string, ((ev: unknown) => void)[]> = {};
    const storage = new Map<string, string>([["helm-hub-key", hub.adminKey]]);
    const location = { origin: "https://hub.example.test", hash: "#events" };

    const win: Record<string, unknown> = {
      location,
      sessionStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, String(v)); },
        removeItem: (k: string) => { storage.delete(k); },
      },
      navigator: { clipboard: { writeText: async () => {} } },
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (listeners[type] ??= []).push(fn); },
      history: { replaceState: (_s: unknown, _t: string, nextHash: string) => { location.hash = nextHash; } },
      confirm: () => true,
      fetch: async (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        return hub.app.request(path, { method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body });
      },
      setTimeout,
      clearTimeout,
      encodeURIComponent,
      decodeURIComponent,
      URL,
      URLSearchParams,
      Date,
      Math,
      JSON,
      Object,
      Array,
      Number,
      String,
      Boolean,
      RegExp,
      Error,
      Promise,
      Set,
      Map,
      Intl,
      parseInt,
      parseFloat,
      isFinite,
      isNaN,
    };

    const doc = {
      getElementById: (id: string) => {
        if (id === "app") return rootEl;
        if (id === "view") return viewEl;
        if (id === "toast") return toastEl;
        if (id === "helm-starter-template") return { textContent: starterJson };
        if (id === "helm-template-schema") return { textContent: schemaJson };
        return null;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (listeners[type] ??= []).push(fn); },
    };
    win.window = win;
    win.self = win;
    win.globalThis = win;
    win.document = doc;

    vm.runInContext(script, vm.createContext(win));
    const flush = async () => {
      for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
    };
    await flush();

    // Events tab renders configured source, copyable URL, waiting/claimed status, and NEVER raw secret.
    expect(viewEl.innerHTML).not.toContain("color:var(--danger)");
    expect(viewEl.innerHTML).not.toContain("is not defined");
    expect(viewEl.innerHTML).toContain("Seeded GitHub");
    expect(viewEl.innerHTML).toContain("https://hub.example.test/webhooks/seeded-gh");
    expect(viewEl.innerHTML).not.toContain("seed-secret-never-shown");
    expect(viewEl.innerHTML).toContain("waiting for pod");
    expect(viewEl.innerHTML).toContain("claimed ×1");
    expect(viewEl.innerHTML).toContain("github.pull_request.merged");

    // Submit the create-webhook-source form to create a Slack source with auto-generated secret.
    const fakeForm = {
      id: "create-webhook-source",
      kind: { value: "slack" },
      name: { value: "Team Slack" },
      slug: { value: "team-slack" },
      scope: { value: "shared" },
      secret: { value: "" },
      generateSecret: { checked: true },
      signatureHeader: { value: "" },
      defaultTopic: { value: "" },
      linkKind: { value: "" },
      externalIdPath: { value: "" },
    };
    for (const fn of listeners.submit ?? []) fn({ target: fakeForm, preventDefault() {} });
    await flush();

    expect(viewEl.innerHTML).toContain("webhook-secret-reveal");
    expect(viewEl.innerHTML).toContain("https://hub.example.test/webhooks/team-slack");
    expect(viewEl.innerHTML).toContain("whsec_");

    // Dismiss the one-time secret reveal and confirm the raw secret is gone from DOM.
    const dismissBtn = {
      dataset: { act: "dismiss-wh-reveal" },
      closest: (sel: string) => (sel.includes("[data-act]") ? dismissBtn : null),
    };
    for (const fn of listeners.click ?? []) fn({ target: dismissBtn, preventDefault() {} });
    await flush();
    expect(viewEl.innerHTML).not.toContain("whsec_");

    // Toggle seeded source disabled via real click handler.
    const toggleBtn = {
      dataset: { act: "wh-toggle", wh: seeded.json.source.id, enabled: "1" },
      closest: (sel: string) => (sel.includes("[data-act]") ? toggleBtn : null),
    };
    for (const fn of listeners.click ?? []) fn({ target: toggleBtn, preventDefault() {} });
    await flush();
    expect(hub.store.getWebhookSourceById(seeded.json.source.id)?.enabled).toBe(false);

    // Delete seeded source via real click handler.
    const deleteBtn = {
      dataset: { act: "wh-delete", wh: seeded.json.source.id, slug: "seeded-gh" },
      closest: (sel: string) => (sel.includes("[data-act]") ? deleteBtn : null),
    };
    for (const fn of listeners.click ?? []) fn({ target: deleteBtn, preventDefault() {} });
    await flush();
    expect(hub.store.getWebhookSourceById(seeded.json.source.id)).toBeNull();
  });
});
