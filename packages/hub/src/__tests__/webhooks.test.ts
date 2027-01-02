import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { HubQueuedEventSchema, HubWebhookSchema, HubWebhookWithSecretSchema, type HubWebhook } from "@helm/protocol";
import { renderDashboardHtml } from "../dashboard";
import { HUB_MIGRATIONS, HubStore } from "../db";
import { extractDotPath } from "../routes/webhooks";
import { createHubServer, type HubServer } from "../server";
import { acceptInvite, call, createUser, type Json } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-webhooks-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHub(opts: Partial<Parameters<typeof createHubServer>[0]> = {}): HubServer {
  const hub = createHubServer({ dataDir: tempDir(), publicUrl: "https://hub.example.test", env: {}, log: () => {}, ...opts });
  cleanups.push(() => hub.close());
  return hub;
}

type User = Awaited<ReturnType<typeof createUser>>;
const SLACK_SECRET = "slack-signing-secret";
const sign = (secret: string, body: string) => createHmac("sha256", secret).update(body).digest("hex");
const path = (webhook: { url: string }) => new URL(webhook.url).pathname;

async function create(hub: HubServer, user: User, body: Json) {
  const res = await call(hub, "POST", "/api/webhooks", { key: user.key, body });
  expect(res.status).toBe(201);
  return HubWebhookWithSecretSchema.parse(res.json) as { webhook: HubWebhook; secret: string };
}
const list = async (hub: HubServer, user: User) => (await call(hub, "GET", "/api/webhooks", { key: user.key })).json.webhooks as HubWebhook[];
const poll = async (hub: HubServer, user: User) =>
  ((await call(hub, "GET", "/api/events/poll", { key: user.key })).json.events as unknown[]).map((e) => HubQueuedEventSchema.parse(e));

const pull = (number = 7, extra: Json = {}) => ({ action: "opened", repository: { full_name: "acme/app" }, pull_request: { number }, ...extra });
function github(hub: HubServer, target: { webhook: HubWebhook; secret: string }, body: Json, opts: { event?: string; delivery?: string; secret?: string; signature?: string } = {}) {
  const raw = JSON.stringify(body);
  return call(hub, "POST", path(target.webhook), {
    body: raw,
    headers: {
      "content-type": "application/json", "x-github-event": opts.event ?? "pull_request", "x-github-delivery": opts.delivery ?? crypto.randomUUID(),
      "x-hub-signature-256": opts.signature ?? `sha256=${sign(opts.secret ?? target.secret, raw)}`,
    },
  });
}

describe("starting on the database of an earlier Hub", () => {
  test("keeps users, keys and clips; the old webhooks and what was queued go", () => {
    const file = join(tempDir(), "hub.db"), raw = new Database(file, { create: true }), at = "2026-12-25T10:00:00.000Z";
    raw.exec("PRAGMA foreign_keys = ON");
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 12)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 12");
    raw.run(`INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at) VALUES ('usr_1', 'a@b.test', 'A', 'admin', 'wh_1', ?, ?)`, [at, at]);
    raw.run(`INSERT INTO hub_api_keys (id, user_id, label, key_prefix, key_hash, created_at) VALUES ('key_1', 'usr_1', 'K', 'hk_', 'hash', ?)`, [at]);
    const columns = (raw.query("PRAGMA table_info(hub_clips)").all() as { name: string; type: string; notnull: number; dflt_value: string | null }[]).filter((c) => c.notnull && c.dflt_value === null || c.name === "id");
    raw.run(`INSERT INTO hub_clips (${columns.map((c) => c.name).join(", ")}) VALUES (${columns.map((c) => c.name === "user_id" ? "'usr_1'" : c.type === "TEXT" ? `'${c.name}'` : "1").join(", ")})`);
    raw.run(`INSERT INTO hub_webhook_sources (id, slug, name, kind, scope, secret, created_at, updated_at) VALUES ('whs_1', 'github-prs', 'GitHub PRs', 'github', 'shared', 's', ?, ?)`, [at, at]);
    for (let n = 1; n <= 3; n++) raw.run(`INSERT INTO hub_events (id, user_id, scope, topic, source, payload_json, headers_json, received_at) VALUES (?, ?, ?, 't', 's', '{}', '{}', ?)`, [`evt_${n}`, n === 1 ? "usr_1" : null, n === 1 ? "personal" : "shared", at]);
    raw.run(`INSERT INTO hub_event_claims (automation_id, event_id, claimed_by_user_id, claimed_by_device_id, claimed_at) VALUES ('hub:github', 'evt_2', 'usr_1', 'laptop', ?)`, [at]);
    raw.run(`INSERT INTO hub_event_cursors (user_id, device_id, last_ack_seq, updated_at) VALUES ('usr_1', 'laptop', 3, ?)`, [at]);
    raw.close();

    const store = new HubStore(file);
    cleanups.push(() => store.close());
    const count = (table: string) => (store.raw.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    expect(store.getUser("usr_1")?.email).toBe("a@b.test");
    expect([count("hub_users"), count("hub_api_keys"), count("hub_clips"), count("hub_events"), count("hub_webhooks")]).toEqual([1, 1, 1, 0, 0]);
    expect(store.raw.query("SELECT name FROM sqlite_master WHERE name = 'hub_webhook_sources'").get()).toBeNull();
    // A computer asks for what came after the last event it had, so numbers go on from there.
    const webhook = store.createWebhook({ userId: "usr_1", name: "New", kind: "github", secret: "s" });
    const { event } = store.enqueueEvent({ userId: "usr_1", webhookId: webhook.id, topic: "t", source: "github", payload: {}, headers: {}, dedupeKey: null });
    expect(event.seq).toBe(4);
    expect(store.waitingEvents("usr_1", 10).events).toEqual([event]);
    expect(store.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
  });

  test("what any computer of a user had acked is done; the rest waits", () => {
    const file = join(tempDir(), "hub.db"), raw = new Database(file, { create: true }), at = "2026-12-25T10:00:00.000Z";
    raw.exec("PRAGMA foreign_keys = ON");
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 18)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 18");
    for (const user of ["usr_1", "usr_2"]) raw.run(`INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at) VALUES (?, ?, 'A', 'member', ?, ?, ?)`, [user, `${user}@b.test`, user, at, at]);
    for (let n = 1; n <= 6; n++) raw.run(`INSERT INTO hub_events (id, user_id, webhook_id, topic, source, payload_json, headers_json, received_at) VALUES (?, ?, 'w', 't', 's', '{}', '{}', ?)`, [`evt_${n}`, n % 2 ? "usr_1" : "usr_2", at]);
    raw.run(`INSERT INTO hub_event_cursors (user_id, device_id, last_ack_seq, updated_at) VALUES ('usr_1', 'laptop', 1, ?), ('usr_1', 'server', 3, ?)`, [at, at]);
    raw.run(`INSERT INTO hub_event_claims (event_id, handler, device_id, claimed_at) VALUES ('evt_5', 'hub:unlinked', 'laptop', ?)`, [at]);
    raw.close();

    const store = new HubStore(file);
    cleanups.push(() => store.close());
    const waiting = (user: string) => store.waitingEvents(user, 10).events.map((e) => e.id);
    expect([waiting("usr_1"), waiting("usr_2")]).toEqual([["evt_5"], ["evt_2", "evt_4", "evt_6"]]);
    expect(store.recentEvents("usr_1", 10).map((e) => e.doneAt)).toEqual([null, at, at]);
    expect(store.raw.query("SELECT name FROM sqlite_master WHERE name LIKE 'hub_event_c%'").all()).toEqual([]);
  });

  test("a v0.2.25 Hub database (version 17) runs migrations 18..21 in order and keeps everything in it, carrying over old template and shared repo", async () => {
    const dir = tempDir(), file = join(dir, "hub.db"), raw = new Database(file, { create: true }), at = "2026-12-20T09:00:00.000Z";
    raw.exec("PRAGMA foreign_keys = ON");
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 17)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 17");
    raw.run(`INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at) VALUES ('usr_1', 'a@b.test', 'Alice', 'member', 'tok_1', ?, ?)`, [at, at]);
    raw.run(`INSERT INTO hub_webhooks (id, user_id, address, name, kind, secret, created_at, updated_at) VALUES ('whk_1', 'usr_1', 'addr_1', 'GitHub', 'github', 'whsec_1', ?, ?)`, [at, at]);
    for (let n = 1; n <= 3; n++) {
      raw.run(`INSERT INTO hub_events (id, user_id, webhook_id, topic, source, payload_json, headers_json, received_at) VALUES (?, 'usr_1', 'whk_1', 'github.push', 'github', '{}', '{}', ?)`, [`evt_${n}`, at]);
    }
    raw.run(`INSERT INTO hub_event_cursors (user_id, device_id, last_ack_seq, updated_at) VALUES ('usr_1', 'laptop', 2, ?)`, [at]);
    raw.run(`INSERT INTO hub_event_claims (event_id, handler, device_id, claimed_at) VALUES ('evt_3', 'hub:unlinked', 'laptop', ?)`, [at]);
    // Seed a v0.2.25 Master Template row in hub_settings.
    raw.run(
      `INSERT INTO hub_settings (key, value_json, updated_at) VALUES ('master_template', ?, ?)`,
      [
        JSON.stringify({
          version: "1.0.0",
          name: "Legacy Co",
          mcpServers: [{ id: "tracker", name: "Tracker", transport: "http", url: "https://tracker.example.test/mcp" }],
          habits: [{ id: "plain", text: "Write in plain words." }],
        }),
        at,
      ],
    );
    raw.close();

    // Seed a v0.2.25 org/shared.git repo with one shared headless automation.
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const sharedBare = join(dir, "repos", "org", "shared.git");
    const work = join(dir, "work-shared");
    mkdirSync(sharedBare, { recursive: true });
    mkdirSync(join(work, "daily-digest"), { recursive: true });
    const gitEnv = { ...process.env, GIT_AUTHOR_NAME: "Alice", GIT_AUTHOR_EMAIL: "a@b.test", GIT_COMMITTER_NAME: "Alice", GIT_COMMITTER_EMAIL: "a@b.test" };
    const runGit = (args: string[], cwd: string) => {
      const r = Bun.spawnSync(["git", ...args], { cwd, env: gitEnv, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`);
    };
    runGit(["init", "--bare", "-b", "main"], sharedBare);
    runGit(["init", "-b", "main"], work);
    writeFileSync(
      join(work, "daily-digest", "automation.json"),
      JSON.stringify({ id: "daily-digest", name: "Daily Digest", description: "Morning summary", kind: "headless", entryFile: "index.ts" }),
    );
    writeFileSync(join(work, "daily-digest", "index.ts"), "export async function run() { return { ok: true }; }\n");
    runGit(["add", "."], work);
    runGit(["commit", "-m", "Add daily-digest"], work);
    runGit(["remote", "add", "origin", sharedBare], work);
    runGit(["push", "origin", "main"], work);

    const hub = createHubServer({ dataDir: dir, dbPath: file, env: {}, log: () => {} });
    cleanups.push(() => hub.close());
    const store = hub.store;

    expect(store.raw.query("PRAGMA user_version").get()).toEqual({ user_version: HUB_MIGRATIONS.at(-1)!.version });
    expect(store.raw.query("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(store.getUser("usr_1")).toMatchObject({ email: "a@b.test", name: "Alice" });
    expect(store.listWebhooks("usr_1").map((w) => w.id)).toEqual(["whk_1"]);
    expect(store.waitingEvents("usr_1", 10).events.map((e) => e.id)).toEqual(["evt_3"]);
    expect(store.recentEvents("usr_1", 10).map((e) => [e.id, e.doneAt])).toEqual([["evt_3", null], ["evt_2", at], ["evt_1", at]]);
    // Migrations 18 (`hub_run_*`), 19 (`hub_event_c*` dropped), 20 (`hub_apps`, `hub_setup_releases`, `hub_idempotency`), and 21 (`hub_idempotency.request_hash`) took effect cleanly.
    const tables = (store.raw.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((r) => r.name);
    expect(tables).toContain("hub_run_pods");
    expect(tables).toContain("hub_runs");
    expect(tables).toContain("hub_run_steps");
    expect(tables).toContain("hub_apps");
    expect(tables).toContain("hub_releases");
    expect(tables).toContain("hub_setup_releases");
    expect(tables).toContain("hub_idempotency");
    const idemCols = (store.raw.query("PRAGMA table_info(hub_idempotency)").all() as { name: string }[]).map((c) => c.name);
    expect(idemCols).toContain("request_hash");
    expect(tables).not.toContain("hub_event_claims");
    expect(tables).not.toContain("hub_event_cursors");

    // Old Master Template + org/shared.git were carried over into Company Setup!
    const setupRes = await call(hub, "GET", "/api/setup", { key: hub.adminKey });
    expect(setupRes.status).toBe(200);
    const items = (setupRes.json.items ?? []) as { kind: string; id: string }[];
    expect(items.some((i) => i.kind === "connection" && i.id === "tracker")).toBe(true);
    expect(items.some((i) => i.kind === "habit" && i.id === "plain")).toBe(true);
    expect(items.some((i) => i.kind === "automation" && i.id === "daily-digest")).toBe(true);
  });
});

describe("a webhook belongs to one user", () => {
  test("the Hub makes the address and the secret, and shows the secret once", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com");
    const made = await create(hub, alice, { name: "GitHub PRs", kind: "github" }), again = await create(hub, alice, { name: "GitHub PRs", kind: "github" });
    expect(made.webhook.url).toMatch(/^https:\/\/hub\.example\.test\/webhooks\/[A-Za-z0-9_-]{32}$/);
    expect(made.secret).toMatch(/^whsec_[A-Za-z0-9_-]{32}$/);
    expect([again.webhook.url === made.webhook.url, again.secret === made.secret]).toEqual([false, false]);
    expect(JSON.stringify(await list(hub, alice))).not.toContain("whsec_");
    // Nobody chooses an address or a secret, and nothing is shared.
    for (const extra of [{ slug: "mine" }, { url: "https://x" }, { address: "mine" }, { scope: "shared" }, { secret: "mine" }, { userId: "usr_x" }]) {
      expect((await call(hub, "POST", "/api/webhooks", { key: alice.key, body: { name: "X", kind: "github", ...extra } })).status).toBe(400);
    }
    // Slack makes its own secret: it has to be given, is never shown, and only Slack takes one.
    expect((await call(hub, "POST", "/api/webhooks", { key: alice.key, body: { name: "S", kind: "slack" } })).status).toBe(400);
    expect((await call(hub, "POST", "/api/webhooks", { key: alice.key, body: { name: "S", kind: "github", slackSecret: SLACK_SECRET } })).status).toBe(400);
    const slack = await call(hub, "POST", "/api/webhooks", { key: alice.key, body: { name: "S", kind: "slack", slackSecret: SLACK_SECRET } });
    expect([slack.status, slack.json.secret, slack.text.includes(SLACK_SECRET)]).toEqual([201, undefined, false]);
  });

  test("everyone manages their own; nobody lists, reads or changes another's, not even an admin, who may only delete", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), bob = await createUser(hub, "bob@example.com"), boss = await createUser(hub, "boss@example.com", { role: "admin" });
    const { webhook } = await create(hub, alice, { name: "Mine", kind: "github" });
    for (const key of [bob.key, boss.key, hub.adminKey]) {
      const others = await call(hub, "GET", "/api/webhooks", { key });
      expect(others.text).not.toContain(webhook.id);
      // The same answer as for one that isn't there, so nobody learns that it is.
      for (const [method, suffix, body] of [["PATCH", "", { enabled: false }], ["PATCH", "", { name: "Bob's" }], ["POST", "/secret", {}]] as const) {
        const real = await call(hub, method, `/api/webhooks/${webhook.id}${suffix}`, { key, body }), none = await call(hub, method, `/api/webhooks/whk_none${suffix}`, { key, body });
        expect([real.status, real.text]).toEqual([none.status, none.text]);
        expect(real.status).toBeOneOf([403, 404]);
      }
    }
    expect((await call(hub, "DELETE", `/api/webhooks/${webhook.id}`, { key: bob.key })).status).toBe(404);
    expect(await list(hub, alice)).toEqual([webhook]);
    for (const [method, target] of [["GET", ""], ["POST", ""], ["PATCH", `/${webhook.id}`], ["POST", `/${webhook.id}/secret`], ["DELETE", `/${webhook.id}`]] as const) {
      expect((await call(hub, method, `/api/webhooks${target}`, method === "GET" ? {} : { body: {} })).status).toBe(401);
    }
    expect((await call(hub, "DELETE", `/api/webhooks/${webhook.id}`, { key: boss.key })).json).toEqual({ ok: true });
    expect(await list(hub, alice)).toEqual([]);
  });

  test("two users with a webhook on the same repo each get their own event and never the other's", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), bob = await createUser(hub, "bob@example.com"), boss = await createUser(hub, "boss@example.com", { role: "admin" });
    const a = await create(hub, alice, { name: "PRs", kind: "github" }), b = await create(hub, bob, { name: "PRs", kind: "github" });
    // Even with one delivery id.
    expect((await github(hub, a, pull(7, { sender: { login: "for-alice" } }), { delivery: "same" })).status).toBe(202);
    expect((await github(hub, b, pull(7, { sender: { login: "for-bob" } }), { delivery: "same" })).status).toBe(202);
    const [mine] = await poll(hub, alice), [theirs] = await poll(hub, bob);
    expect([(await poll(hub, alice)).length, mine!.webhookId, mine!.payload.sender]).toEqual([1, a.webhook.id, { login: "for-alice" }]);
    expect([(await poll(hub, bob)).length, theirs!.webhookId, theirs!.payload.sender]).toEqual([1, b.webhook.id, { login: "for-bob" }]);
    // Nor by id, nor for an admin, whose overview only counts.
    expect((await call(hub, "POST", "/api/events/done", { key: bob.key, body: { ids: [mine!.id] } })).json).toEqual({ done: 0 });
    expect(await poll(hub, alice)).toHaveLength(1);
    expect((await call(hub, "GET", "/api/events/recent", { key: alice.key })).json.events).toHaveLength(1);
    for (const key of [boss.key, hub.adminKey]) for (const url of ["/api/events/recent", "/api/admin/overview", "/api/admin/users"]) {
      const seen = await call(hub, "GET", url, { key });
      expect(seen.text).not.toContain("for-alice");
      expect(seen.text).not.toContain(a.webhook.id);
      expect(seen.text).not.toContain(path(a.webhook));
    }
  });

  test("a deleted address and a paused one are gone for the sender; so are those of a disabled user", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), made = await create(hub, alice, { name: "PRs", kind: "github" });
    const patch = (body: Json) => call(hub, "PATCH", `/api/webhooks/${made.webhook.id}`, { key: alice.key, body });
    expect(HubWebhookSchema.parse((await patch({ enabled: false })).json.webhook).enabled).toBe(false);
    expect((await github(hub, made, pull())).status).toBe(404);
    await patch({ enabled: true, name: "Renamed" });
    expect((await github(hub, made, pull())).status).toBe(202);
    expect((await list(hub, alice))[0]).toMatchObject({ name: "Renamed", url: made.webhook.url });
    await call(hub, "POST", `/api/admin/users/${alice.userId}/disable`, { key: hub.adminKey });
    expect((await github(hub, made, pull())).status).toBe(404);
    const again = await call(hub, "POST", `/api/admin/users/${alice.userId}/enable`, { key: hub.adminKey });
    alice.key = await acceptInvite(hub, again.json.invite.url);
    expect((await call(hub, "DELETE", `/api/webhooks/${made.webhook.id}`, { key: alice.key })).status).toBe(200);
    expect((await github(hub, made, pull())).status).toBe(404);
    expect((await call(hub, "DELETE", `/api/webhooks/${made.webhook.id}`, { key: alice.key })).status).toBe(404);
    const next = await create(hub, alice, { name: "PRs", kind: "github" });
    expect(next.webhook.url).not.toBe(made.webhook.url);
    // The ways in that belonged to nobody, or could not be paused, are gone.
    for (const url of ["/hooks/org/x", "/hooks/x", "/webhooks/github-prs"]) expect((await call(hub, "POST", url, { body: {} })).status).toBe(404);
  });

  test("a new secret keeps the address, and the old one stops at once", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), made = await create(hub, alice, { name: "PRs", kind: "github" });
    const res = await call(hub, "POST", `/api/webhooks/${made.webhook.id}/secret`, { key: alice.key, body: {} });
    const next = HubWebhookWithSecretSchema.parse(res.json);
    expect([res.status, next.webhook.url, next.secret === made.secret]).toEqual([200, made.webhook.url, false]);
    expect((await github(hub, made, pull())).status).toBe(401);
    expect((await github(hub, made, pull(), { secret: next.secret! })).status).toBe(202);
    const slack = await create(hub, alice, { name: "S", kind: "slack", slackSecret: SLACK_SECRET });
    expect((await call(hub, "POST", `/api/webhooks/${slack.webhook.id}/secret`, { key: alice.key, body: {} })).status).toBe(400);
    expect((await call(hub, "POST", `/api/webhooks/${slack.webhook.id}/secret`, { key: alice.key, body: { slackSecret: "another-secret" } })).status).toBe(200);
    expect((await call(hub, "POST", `/api/webhooks/${made.webhook.id}/secret`, { key: alice.key, body: { slackSecret: "another-secret" } })).status).toBe(400);
  });
});

describe("one user's computers", () => {
  const done = (hub: HubServer, user: User, ids: string[]) => call(hub, "POST", "/api/events/done", { key: user.key, body: { ids } });

  test("an event waits, for whichever computer asks, until one is done with it", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), made = await create(hub, alice, { name: "PRs", kind: "github" });
    for (let n = 1; n <= 3; n++) await github(hub, made, pull(n));
    const page = await call(hub, "GET", "/api/events/poll?limit=2", { key: alice.key });
    expect([page.json.events.length, page.json.remainingCount]).toEqual([2, 1]);
    const [first, second, third] = (await poll(hub, alice)).map((e) => e.id) as [string, string, string];
    expect(page.json.events.map((e: Json) => e.id)).toEqual([first, second]);
    // In any order: one that failed does not hold up the others.
    expect((await done(hub, alice, [second, third, "evt_none"])).json).toEqual({ done: 2 });
    expect((await done(hub, alice, [second])).json).toEqual({ done: 0 });
    expect((await poll(hub, alice)).map((e) => e.id)).toEqual([first]);
    const recent = (await call(hub, "GET", "/api/events/recent", { key: alice.key })).json.events as Json[];
    expect(recent.map((e) => [e.id, !!e.doneAt])).toEqual([[third, true], [second, true], [first, false]]);
    for (const ids of [[], Array.from({ length: 101 }, (_, n) => `evt_${n}`)]) expect((await done(hub, alice, ids)).status).toBe(400);
    for (const [method, url] of [["GET", "/api/events/poll"], ["POST", "/api/events/done"]] as const) expect((await call(hub, method, url, method === "GET" ? {} : { body: { ids: [first] } })).status).toBe(401);
  });

  test("only what was done a month ago is deleted, when something new comes for that user", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), made = await create(hub, alice, { name: "PRs", kind: "github" });
    for (let n = 1; n <= 3; n++) await github(hub, made, pull(n), { delivery: `d${n}` });
    const ids = (await poll(hub, alice)).map((e) => e.id), ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    hub.store.raw.run("UPDATE hub_events SET received_at = ?", [ago(90)]);
    hub.store.raw.run("UPDATE hub_events SET done_at = ? WHERE id = ?", [ago(31), ids[0]!]);
    hub.store.raw.run("UPDATE hub_events SET done_at = ? WHERE id = ?", [ago(29), ids[1]!]);
    // Sent again after it was done, it is still known.
    expect((await github(hub, made, pull(2), { delivery: "d2" })).json.deduped).toBe(true);
    await github(hub, made, pull(4));
    expect(hub.store.recentEvents(alice.userId, 10).map((e) => e.id).slice(1)).toEqual([ids[2]!, ids[1]!]);
    expect((await poll(hub, alice))[0]!.id).toBe(ids[2]!);
  });
});

describe("what comes in (POST /webhooks/<address>)", () => {
  test("GitHub: signature, ping, topics, PR ids and repeated deliveries", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), made = await create(hub, alice, { name: "PRs", kind: "github" });
    for (const signature of ["", "sha256=", `sha256=${"0".repeat(64)}`, sign(made.secret, JSON.stringify(pull()))]) expect((await github(hub, made, pull(), { signature })).status).toBe(401);
    expect((await github(hub, made, { zen: "x" }, { event: "ping" })).json).toEqual({ ok: true, pong: true });
    expect(await poll(hub, alice)).toEqual([]);

    const first = await github(hub, made, pull(), { delivery: "d1" }), again = await github(hub, made, pull(), { delivery: "d1" });
    expect([first.status, first.json.deduped, again.json.deduped, again.json.eventId === first.json.eventId]).toEqual([202, false, true, true]);
    await github(hub, made, { ...pull(), action: "closed", pull_request: { number: 7, merged: true } });
    await github(hub, made, { action: "created", repository: { full_name: "acme/app" }, issue: { number: 8, pull_request: {} } }, { event: "issue_comment" });
    await github(hub, made, { action: "created", repository: { full_name: "acme/app" }, issue: { number: 9 } }, { event: "issue_comment" });
    await github(hub, made, { action: "completed", repository: { full_name: "acme/app" }, check_run: { pull_requests: [{ number: 5 }] } }, { event: "check_run" });
    expect((await poll(hub, alice)).map((e) => [e.topic, e.headers["x-helm-external-id"]])).toEqual([
      ["github.pull_request.opened", "acme/app#7"], ["github.pull_request.merged", "acme/app#7"], ["github.issue_comment.created", "acme/app#8"],
      ["github.issue_comment.created", undefined], ["github.check_run.completed", "acme/app#5"],
    ]);
  });

  test("a sender's own x-helm headers and credentials are not kept", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), made = await create(hub, alice, { name: "Any", kind: "generic" });
    const res = await call(hub, "POST", path(made.webhook), { key: made.secret, body: { a: 1 }, headers: { "x-helm-external-id": "acme/app#1", "x-helm-webhook-kind": "slack", "x-helm-link-kind": "github_pr", cookie: "c", "x-other": "kept" } });
    expect(res.status).toBe(202);
    const [event] = await poll(hub, alice);
    expect(event!.headers).toMatchObject({ "x-helm-webhook-kind": "generic", "x-helm-webhook-id": made.webhook.id, "x-helm-webhook-name": "Any", "x-other": "kept" });
    expect([event!.headers["x-helm-external-id"], event!.headers["x-helm-link-kind"], event!.headers.authorization, event!.headers.cookie]).toEqual([undefined, "webhook", undefined, undefined]);
  });

  test("Slack: its signature within five minutes, its address check, and thread ids", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), { webhook } = await create(hub, alice, { name: "S", kind: "slack", slackSecret: SLACK_SECRET });
    const send = (body: Json, ts = Math.floor(Date.now() / 1000), secret = SLACK_SECRET) => {
      const raw = JSON.stringify(body);
      return call(hub, "POST", path(webhook), { body: raw, headers: { "content-type": "application/json", "x-slack-request-timestamp": String(ts), "x-slack-signature": `v0=${sign(secret, `v0:${ts}:${raw}`)}` } });
    };
    const message = { type: "event_callback", event_id: "Ev1", event: { type: "message", channel: "C1", ts: "1.2", thread_ts: "1.0", text: "hi" } };
    expect((await send({ type: "url_verification", challenge: "c" }, undefined, "wrong-secret")).status).toBe(401);
    expect((await send({ type: "url_verification", challenge: "c" })).json).toEqual({ challenge: "c" });
    expect((await send(message, Math.floor(Date.now() / 1000) - 600)).status).toBe(401);
    expect((await send(message)).status).toBe(200);
    expect((await send(message)).json.deduped).toBe(true);
    // A mention comes twice, with an id each.
    expect((await send({ ...message, event_id: "Ev2", event: { ...message.event, type: "app_mention" } })).json.deduped).toBe(false);
    const [first, copy] = await poll(hub, alice);
    expect([first, copy].map((e) => [e!.topic, e!.headers["x-helm-external-id"]])).toEqual([["slack.message", "C1:1.0"], ["slack.app_mention", "C1:1.0"]]);
  });

  test("any other sender: always a secret, by signature, bearer or in the address; topics, ids, odd bodies and size", async () => {
    const hub = makeHub({ maxWebhookBytes: 200 }), alice = await createUser(hub, "alice@example.com");
    const made = await create(hub, alice, { name: "Linear Issues!", kind: "generic", linkKind: "linear_issue", externalIdPath: "issue.identifier", signatureHeader: "Linear-Signature" });
    const raw = JSON.stringify({ issue: { identifier: "ENG-42" } }), post = (headers: Record<string, string>, body: string = raw, tail = "") => call(hub, "POST", path(made.webhook) + tail, { body, headers });
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: "Bearer nope" })).status).toBe(401);
    expect((await post({ "linear-signature": sign("nope", raw) })).status).toBe(401);
    expect((await post({ "linear-signature": sign(made.secret, raw) })).status).toBe(202);
    expect((await post({ authorization: `Bearer ${made.secret}` }, raw, "/issue/created")).status).toBe(202);
    // `https://helm:<secret>@hub/...`, for senders that can neither sign nor set a header.
    expect((await post({ authorization: `Basic ${btoa(`helm:${made.secret}`)}` }, "plain text")).status).toBe(202);
    expect((await post({ authorization: `Bearer ${made.secret}` }, JSON.stringify({ big: "x".repeat(300) }))).status).toBe(413);
    const events = await poll(hub, alice);
    expect(events.map((e) => [e.topic, e.headers["x-helm-external-id"], e.headers["x-helm-link-kind"]])).toEqual([
      ["webhook.linear-issues", "ENG-42", "linear_issue"], ["webhook.linear-issues.issue.created", "ENG-42", "linear_issue"], ["webhook.linear-issues", undefined, "linear_issue"],
    ]);
    expect(events[2]!.payload).toEqual({ raw: "plain text" });
    const topic = await create(hub, alice, { name: "T", kind: "generic", defaultTopic: "ci" });
    await call(hub, "POST", `${path(topic.webhook)}/build/failed`, { key: topic.secret, body: {} });
    expect((await poll(hub, alice)).at(-1)!.topic).toBe("ci.build.failed");
  });

  test("a failure puts no address in the log or a crash report", async () => {
    const seen: string[] = [], hub = makeHub({ log: (line) => { seen.push(line); }, reportError: (error, context) => { seen.push(String(error), JSON.stringify(context)); } });
    const alice = await createUser(hub, "alice@example.com"), made = await create(hub, alice, { name: "PRs", kind: "github" });
    hub.store.enqueueEvent = () => { throw new Error("disk full"); };
    expect((await github(hub, made, pull())).status).toBe(500);
    expect(seen.join("\n")).toContain("disk full");
    expect(seen.join("\n")).not.toContain(path(made.webhook).split("/")[2]!);
  });

  test("an id path never reaches outside the payload", () => {
    const sample = { issue: { identifier: "ENG-42", count: 7 } };
    expect(["issue.identifier", "issue.count", "missing.path", "__proto__.toString", "issue.constructor.name", "toString"].map((p) => extractDotPath(sample, p))).toEqual(["ENG-42", "7", null, null, null, null]);
  });
});

describe("the dashboard", () => {
  async function open(hub: HubServer, key: string) {
    const asked: string[] = [], answer = { yes: true };
    let pending = 0;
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
    const storage = new Map<string, string>([["helm-hub-key", key]]);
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
      confirm: (text: string) => { asked.push(text); return answer.yes; },
      fetch: async (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        pending++;
        return Promise.resolve(hub.app.request(path, { method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body })).finally(() => { pending--; });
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
    // Until nothing is on its way to the Hub any more, for a few turns in a row.
    const flush = async () => {
      for (let quiet = 0; quiet < 5; quiet = pending ? 0 : quiet + 1) await new Promise((r) => setTimeout(r, 2));
    };
    await flush();

    const act = async (dataset: Record<string, string>) => {
      const button = { dataset, closest: (selector: string) => selector.includes("[data-act]") ? button : null };
      for (const fn of listeners.click ?? []) fn({ target: button, preventDefault() {} });
      await flush();
    };
    const submit = async (id: string, fields: Record<string, string>) => {
      for (const fn of listeners.submit ?? []) fn({ target: { id, ...Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, { value }])) }, preventDefault() {} });
      await flush();
    };
    return { asked, answer, act, submit, seen: () => viewEl.innerHTML, unload: () => { let stopped = false; for (const fn of listeners.beforeunload ?? []) fn({ preventDefault() { stopped = true; } }); return stopped; } };
  }

  test("a person makes, renews, pauses, deletes and makes again their own webhook, and is told before losing a secret", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), page = await open(hub, alice.key);
    expect(page.seen()).toContain("No webhooks yet");
    await page.submit("create-webhook", { kind: "github", name: "PRs <b>" });
    const [made] = hub.store.listWebhooks(alice.userId);
    expect(page.seen()).toContain(made!.secret);
    expect(page.seen()).toContain(`https://hub.example.test/webhooks/${made!.address}`);
    expect(page.seen()).toContain("PRs &lt;b&gt;");
    // Not copied: putting it away, and closing the page, ask first.
    expect(page.unload()).toBe(true);
    page.answer.yes = false; await page.act({ act: "wh-secret-done" });
    expect(page.asked.at(-1)).toContain("not copied the secret");
    expect(page.seen()).toContain(made!.secret);
    page.answer.yes = true; await page.act({ copy: made!.secret }); await page.act({ act: "wh-secret-done" });
    expect([page.asked.length, page.unload(), page.seen().includes(made!.secret)]).toEqual([1, false, false]);

    const row = { wh: made!.id, kind: "github", name: made!.name };
    await page.act({ act: "wh-secret", ...row });
    expect(page.asked.at(-1)).toContain("old one stops working at once");
    const renewed = hub.store.getWebhook(alice.userId, made!.id)!;
    expect([renewed.secret === made!.secret, renewed.address === made!.address, page.seen().includes(renewed.secret)]).toEqual([false, true, true]);
    await page.act({ copy: renewed.secret }); await page.act({ act: "wh-toggle", ...row, enabled: "1" });
    expect(page.seen()).toContain("paused");
    await page.act({ act: "wh-delete", ...row });
    expect([hub.store.listWebhooks(alice.userId).length, page.seen().includes("Create again"), page.seen().includes(renewed.secret)]).toEqual([0, true, false]);
    await page.act({ act: "wh-again" });
    expect(page.seen()).toContain('value="PRs &lt;b&gt;"');
  });

  test("made again, a webhook keeps its options; signing out asks about a secret, and leaves nothing for the next person", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), options = { defaultTopic: "linear.issue", linkKind: "linear_issue", externalIdPath: "data.id", signatureHeader: "linear-signature" };
    const { webhook } = await create(hub, alice, { name: "Linear", kind: "generic", ...options }), page = await open(hub, alice.key);
    await page.act({ act: "wh-delete", wh: webhook.id, kind: "generic", name: "Linear" }); await page.act({ act: "wh-again" });
    for (const value of ["Linear", ...Object.values(options)]) expect(page.seen()).toContain(`value="${value}"`);
    await page.submit("create-webhook", { kind: "generic", name: "Linear", ...options });
    const [again] = hub.store.listWebhooks(alice.userId);
    expect(again).toMatchObject(options);
    page.answer.yes = false; await page.act({ act: "logout" });
    expect([page.asked.at(-1)!.includes("not copied"), page.seen().includes(again!.secret)]).toEqual([true, true]);
  });

  test("an admin sees nobody's webhooks or events, and can delete one by its address", async () => {
    const hub = makeHub(), alice = await createUser(hub, "alice@example.com"), made = await create(hub, alice, { name: "Secret project", kind: "github" });
    await github(hub, made, pull(7, { title: "for-alice" }));
    const page = await open(hub, hub.adminKey);
    for (const text of ["Secret project", "for-alice", path(made.webhook)]) expect(page.seen()).not.toContain(text);
    expect(page.seen()).toContain("Webhooks belong to a person");
    await page.submit("delete-any-webhook", { address: made.webhook.url });
    expect(await list(hub, alice)).toEqual([]);
  });
});
