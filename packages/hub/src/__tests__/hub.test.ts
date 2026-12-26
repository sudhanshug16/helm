import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  getHubMasterTemplateJsonSchema,
  HubEventClaimResponseSchema,
  HubIdentitySchema,
  HubMasterTemplateSchema,
  HubQueuedEventSchema,
  IssueReportSchema,
  type HubAutomationRunReport,
} from "@helm/protocol";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { DUPLICATE_API_KEY_ERROR, keyDisplayPrefix, sha256Hex } from "../auth";
import { HUB_MIGRATIONS, HubStore } from "../db";
import { MASTER_TEMPLATE_SETTING_KEY, STARTER_MASTER_TEMPLATE } from "../routes/template";
import { loadTemplateSchemaForm, TEMPLATE_FORM_SCRIPT } from "../template-schema-form";
import { USAGE_DASHBOARD_SCRIPT } from "../usage-dashboard";
import { call, createUser, sse, type Json } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeHub(opts: Partial<HubServerOptions> = {}): { hub: HubServer; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-test-"));
  const hub = createHubServer({ dataDir: dir, publicUrl: "https://hub.test", env: {}, log: () => {}, ...opts });
  cleanups.push(async () => {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { hub, dir };
}

describe("bootstrap + users + keys", () => {
  test("generates a 0600 admin key and org hook token on first boot and reuses them", async () => {
    const { hub, dir } = makeHub();
    expect(hub.adminKeyGenerated).toBe(true);
    const path = join(dir, "admin-key.txt");
    expect(readFileSync(path, "utf8").trim()).toBe(hub.adminKey);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, "org-hook-token.txt")).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dir, "repos", "org", "shared.git", "HEAD"))).toBe(true);
    const adminKey = hub.adminKey;
    const orgToken = hub.orgHookToken;
    await hub.close();
    const again = createHubServer({ dataDir: dir, env: {}, log: () => {} });
    cleanups.push(() => again.close());
    expect(again.adminKeyGenerated).toBe(false);
    expect(again.adminKey).toBe(adminKey);
    expect(again.orgHookToken).toBe(orgToken);
  });

  test("explicit admin key is used and never written to disk", () => {
    const { hub, dir } = makeHub({ adminKey: "explicit-admin-key" });
    expect(hub.adminKey).toBe("explicit-admin-key");
    expect(hub.adminKeyPath).toBeNull();
    expect(existsSync(join(dir, "admin-key.txt"))).toBe(false);
  });

  test("user + key lifecycle, /api/me, admin gating", async () => {
    const { hub, dir } = makeHub();
    expect((await call(hub, "GET", "/api/admin/users")).status).toBe(401);
    expect((await call(hub, "GET", "/api/admin/users", { key: "hk_bogus" })).status).toBe(401);

    const alice = await createUser(hub, "Alice@Example.com", { name: "Alice", allowedProviders: ["anthropic"], monthlyTokenLimit: 5000 });
    expect(alice.key.startsWith("hk_")).toBe(true);
    expect(alice.userId.startsWith("usr_")).toBe(true);
    expect(alice.res.json.webhookBaseUrl).toBe(`https://hub.test/hooks/${alice.webhookToken}`);
    expect(alice.res.json.gitUserRepoUrl).toBe(`https://hub.test/git/users/${alice.userId}.git`);
    expect(existsSync(join(dir, "repos", "users", `${alice.userId}.git`, "HEAD"))).toBe(true);

    // Raw key never stored — only its SHA-256.
    const rows = hub.store.raw.query("SELECT key_hash, key_prefix FROM hub_api_keys").all() as { key_hash: string; key_prefix: string }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.key_hash).toBe(sha256Hex(alice.key));
    expect(alice.key.startsWith(rows[0]?.key_prefix ?? "x")).toBe(true);
    const dbBytes = readFileSync(join(dir, "hub.db"));
    expect(dbBytes.includes(Buffer.from(alice.key))).toBe(false);

    expect((await call(hub, "POST", "/api/admin/users", { key: hub.adminKey, body: { email: "alice@example.com" } })).status).toBe(409);
    expect((await call(hub, "POST", "/api/admin/users", { key: hub.adminKey, body: { email: "nope" } })).status).toBe(400);

    const me = await call(hub, "GET", "/api/me", { key: alice.key });
    expect(me.status).toBe(200);
    const identity = HubIdentitySchema.parse(me.json);
    expect(identity).toMatchObject({
      userId: alice.userId,
      email: "alice@example.com",
      name: "Alice",
      role: "member",
      webhookBaseUrl: `https://hub.test/hooks/${alice.webhookToken}`,
      gitUserRepoUrl: `https://hub.test/git/users/${alice.userId}.git`,
      gitOrgRepoUrl: "https://hub.test/git/org/shared.git",
      allowedProviders: ["anthropic"],
      monthlyTokenLimit: 5000,
    });
    // Other key headers work too.
    expect((await call(hub, "GET", "/api/me", { headers: { "x-api-key": alice.key } })).status).toBe(200);
    // Bootstrap admin key has no user identity.
    expect((await call(hub, "GET", "/api/me", { key: hub.adminKey })).status).toBe(403);

    // Members cannot use admin endpoints.
    expect((await call(hub, "GET", "/api/admin/users", { key: alice.key })).status).toBe(403);

    const list = await call(hub, "GET", "/api/admin/users", { key: hub.adminKey });
    expect(list.status).toBe(200);
    expect(list.json.users).toHaveLength(1);
    expect(list.json.users[0].keys[0].prefix).toBe(rows[0]?.key_prefix);
    expect(list.json.users[0].usage.requests).toBe(0);
    expect(JSON.stringify(list.json)).not.toContain(alice.key);

    // Second key, then revoke the first.
    const k2 = await call(hub, "POST", `/api/admin/users/${alice.userId}/keys`, { key: hub.adminKey, body: { label: "laptop" } });
    expect(k2.status).toBe(201);
    const key2 = k2.json.apiKey.key as string;
    expect((await call(hub, "GET", "/api/me", { key: key2 })).status).toBe(200);
    const firstKeyId = list.json.users[0].keys[0].id as string;
    expect((await call(hub, "DELETE", `/api/admin/keys/${firstKeyId}`, { key: hub.adminKey })).status).toBe(200);
    expect((await call(hub, "GET", "/api/me", { key: alice.key })).status).toBe(401);
    expect((await call(hub, "GET", "/api/me", { key: key2 })).status).toBe(200);

    // Promote to admin → can use admin endpoints with a user key.
    const patched = await call(hub, "PATCH", `/api/admin/users/${alice.userId}`, {
      key: hub.adminKey,
      body: { role: "admin", monthlyTokenLimit: null, allowedProviders: [] },
    });
    expect(patched.json.user).toMatchObject({ role: "admin", monthlyTokenLimit: null, allowedProviders: [] });
    expect((await call(hub, "GET", "/api/admin/overview", { key: key2 })).status).toBe(200);

    // Disable → key stops working.
    await call(hub, "PATCH", `/api/admin/users/${alice.userId}`, { key: hub.adminKey, body: { disabled: true } });
    expect((await call(hub, "GET", "/api/me", { key: key2 })).status).toBe(401);

    const session = await call(hub, "GET", "/api/session", { key: hub.adminKey });
    expect(session.json).toMatchObject({ kind: "admin", isAdmin: true, user: null });
  });

  test("exact custom API keys: create, auth across /api/me, /p/:slug, /proxy/*, rename, 409 duplicate, hka_/adminKey rejection, and self-service /api/me/keys", async () => {
    const upstreamSeen: { url: string; auth: string | null }[] = [];
    const { hub, dir } = makeHub({
      adminKey: "bootstrap-custom-admin-secret",
      upstreamBases: { openai: "http://openai.fake" },
      upstreamKeys: { openai: "sk-vendor-openai" },
      fetch: async (req) => {
        upstreamSeen.push({ url: req.url, auth: req.headers.get("authorization") });
        const url = new URL(req.url);
        if (url.pathname.endsWith("/models")) {
          return Response.json({ object: "list", data: [{ id: "gpt-5.2" }] });
        }
        return Response.json({ id: "cmpl_1", model: "gpt-5.2", usage: { prompt_tokens: 10, completion_tokens: 5 } });
      },
    });

    // Add a built-in /p/<slug> provider so we verify custom keys work on native provider routes too.
    const prov = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: { slug: "compat-main", name: "Compat", type: "openai_compatible", config: { baseUrl: "http://compat.fake/v1", apiKey: "sk-upstream-compat" } },
    });
    expect(prov.status).toBe(201);

    // 1. Create user with an optional custom exact initial key + label (padded whitespace is trimmed).
    const initialCustomKey = "sk-custom-alice-exact-key-2026";
    const aliceRes = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "alice@custom.test", name: "Alice", keyLabel: "MacBook Pro", key: `  ${initialCustomKey}  ` },
    });
    expect(aliceRes.status).toBe(201);
    expect(aliceRes.json.apiKey.key).toBe(initialCustomKey);
    expect(aliceRes.json.apiKey.label).toBe("MacBook Pro");
    expect(aliceRes.json.apiKey.prefix).toBe(keyDisplayPrefix(initialCustomKey));
    const aliceId = aliceRes.json.user.id as string;
    const aliceKeyId = aliceRes.json.apiKey.id as string;

    // Raw custom key is never stored in hub.db or leaked in list views.
    expect(readFileSync(join(dir, "hub.db")).includes(Buffer.from(initialCustomKey))).toBe(false);
    const adminList = await call(hub, "GET", "/api/admin/users", { key: hub.adminKey });
    expect(JSON.stringify(adminList.json)).not.toContain(initialCustomKey);

    // Authenticate with the non-hk_ exact custom key across /api/me, /p/:slug/*, /proxy/*, and multiple header styles.
    expect((await call(hub, "GET", "/api/me", { key: initialCustomKey })).status).toBe(200);
    expect((await call(hub, "GET", "/api/me", { headers: { "x-api-key": initialCustomKey } })).status).toBe(200);
    expect((await call(hub, "GET", "/api/me", { headers: { "x-goog-api-key": initialCustomKey } })).status).toBe(200);
    expect((await call(hub, "GET", `/p/compat-main/v1/models`, { key: initialCustomKey })).status).toBe(200);
    expect((await call(hub, "GET", `/p/compat-main/v1/models?key=${encodeURIComponent(initialCustomKey)}`)).status).toBe(200);
    expect((await call(hub, "POST", "/proxy/llm/openai/v1/chat/completions", { key: initialCustomKey, body: { model: "gpt-5.2" } })).status).toBe(200);
    expect(upstreamSeen.some((r) => r.url === "http://compat.fake/v1/models" && r.auth === "Bearer sk-upstream-compat")).toBe(true);

    // 2. Reject invalid custom keys on POST /api/admin/users without creating an orphan user!
    for (const badKey of ["abc", "has space", "tab\there", "emoji-\u2603", "x".repeat(257), "hka_reserved_prefix", hub.adminKey]) {
      const bad = await call(hub, "POST", "/api/admin/users", {
        key: hub.adminKey,
        body: { email: "orphan@custom.test", key: badKey },
      });
      expect(bad.status).toBe(400);
    }
    // Duplicate active key on POST /api/admin/users → 409 and no orphan user created.
    const dupUser = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "orphan@custom.test", key: initialCustomKey },
    });
    expect(dupUser.status).toBe(409);
    expect(dupUser.json.error).toBe(DUPLICATE_API_KEY_ERROR);
    expect(hub.store.getUserByEmail("orphan@custom.test")).toBeNull();

    // 3. Admin issues additional exact key (including short 4-char boundary key) and blank-key auto-gen.
    const shortKey = "abcd";
    const shortRes = await call(hub, "POST", `/api/admin/users/${aliceId}/keys`, {
      key: hub.adminKey,
      body: { label: "Short CLI", key: shortKey },
    });
    expect(shortRes.status).toBe(201);
    expect(shortRes.json.apiKey.key).toBe(shortKey);
    expect(shortRes.json.apiKey.prefix).toBe("ab"); // never leaks full 4-char key
    expect((await call(hub, "GET", "/api/me", { key: shortKey })).status).toBe(200);

    const autoRes = await call(hub, "POST", `/api/admin/users/${aliceId}/keys`, {
      key: hub.adminKey,
      body: { label: "Auto Key", key: "   " },
    });
    expect(autoRes.status).toBe(201);
    expect((autoRes.json.apiKey.key as string).startsWith("hk_")).toBe(true);

    // Duplicate exact key on POST /api/admin/users/:id/keys → 409.
    const dupAdminKey = await call(hub, "POST", `/api/admin/users/${aliceId}/keys`, {
      key: hub.adminKey,
      body: { label: "Dup", key: initialCustomKey },
    });
    expect(dupAdminKey.status).toBe(409);
    expect(dupAdminKey.json.error).toBe(DUPLICATE_API_KEY_ERROR);

    // 4. Admin rename key label (`PATCH /api/admin/keys/:keyId`).
    const renamed = await call(hub, "PATCH", `/api/admin/keys/${aliceKeyId}`, {
      key: hub.adminKey,
      body: { label: "Work MacBook M4" },
    });
    expect(renamed.status).toBe(200);
    expect(renamed.json.key.label).toBe("Work MacBook M4");
    expect((await call(hub, "PATCH", "/api/admin/keys/key_missing", { key: hub.adminKey, body: { label: "X" } })).status).toBe(404);
    expect((await call(hub, "PATCH", `/api/admin/keys/${aliceKeyId}`, { key: initialCustomKey, body: { label: "Nope" } })).status).toBe(403);

    // 5. Self-service `/api/me/keys` (GET, POST, PATCH, DELETE) + cross-user isolation.
    const bob = await createUser(hub, "bob@custom.test", { name: "Bob" });
    // Bootstrap admin key has no user identity → 403 on /api/me/keys.
    expect((await call(hub, "GET", "/api/me/keys", { key: hub.adminKey })).status).toBe(403);
    expect((await call(hub, "GET", "/api/me/keys")).status).toBe(401);

    const aliceKeys = await call(hub, "GET", "/api/me/keys", { key: initialCustomKey });
    expect(aliceKeys.status).toBe(200);
    expect(aliceKeys.json.keys).toHaveLength(3);
    expect(JSON.stringify(aliceKeys.json)).not.toContain(initialCustomKey);
    expect(JSON.stringify(aliceKeys.json)).not.toContain(`"${shortKey}"`);

    // Bob creates his own custom exact key via /api/me/keys.
    const bobCustom = "bob-claude-code-exact-key";
    const bobCreate = await call(hub, "POST", "/api/me/keys", {
      key: bob.key,
      body: { label: "Claude Code", key: bobCustom },
    });
    expect(bobCreate.status).toBe(201);
    expect(bobCreate.json.apiKey.key).toBe(bobCustom);
    const bobCustomId = bobCreate.json.apiKey.id as string;
    expect((await call(hub, "GET", "/api/me", { key: bobCustom })).json.email).toBe("bob@custom.test");

    // Bob cannot steal Alice's exact active key (409), use hka_ (400), or match adminKey (400).
    const bobDup = await call(hub, "POST", "/api/me/keys", { key: bob.key, body: { label: "Steal", key: initialCustomKey } });
    expect(bobDup.status).toBe(409);
    expect(bobDup.json.error).toBe(DUPLICATE_API_KEY_ERROR);
    expect((await call(hub, "POST", "/api/me/keys", { key: bob.key, body: { key: "hka_nope1234" } })).status).toBe(400);
    expect((await call(hub, "POST", "/api/me/keys", { key: bob.key, body: { key: hub.adminKey } })).status).toBe(400);

    // Bob renames his own key, cannot rename or revoke Alice's key!
    const bobRename = await call(hub, "PATCH", `/api/me/keys/${bobCustomId}`, { key: bobCustom, body: { label: "Codex Desktop" } });
    expect(bobRename.status).toBe(200);
    expect(bobRename.json.key.label).toBe("Codex Desktop");
    expect((await call(hub, "PATCH", `/api/me/keys/${aliceKeyId}`, { key: bobCustom, body: { label: "Hacked" } })).status).toBe(404);
    expect((await call(hub, "DELETE", `/api/me/keys/${aliceKeyId}`, { key: bobCustom })).status).toBe(404);
    expect((await call(hub, "GET", "/api/me", { key: initialCustomKey })).status).toBe(200); // Alice's key still works!

    // Bob revokes his own key → 401 afterwards, cannot rename revoked key (409), and can re-issue same exact string!
    expect((await call(hub, "DELETE", `/api/me/keys/${bobCustomId}`, { key: bob.key })).status).toBe(200);
    expect((await call(hub, "GET", "/api/me", { key: bobCustom })).status).toBe(401);
    expect((await call(hub, "PATCH", `/api/me/keys/${bobCustomId}`, { key: bob.key, body: { label: "After Revoke" } })).status).toBe(409);
    const reissued = await call(hub, "POST", "/api/me/keys", { key: bob.key, body: { label: "Reissued", key: bobCustom } });
    expect(reissued.status).toBe(201);
    expect((await call(hub, "GET", "/api/me", { key: bobCustom })).status).toBe(200);

    // Defense-in-depth: even if a row with an `hka_` hash somehow existed in SQLite, HubAuth.resolve rejects it.
    const fakeHka = "hka_forged_db_key";
    hub.store.insertApiKey({ userId: aliceId, label: "forged", prefix: "hka_f", hash: sha256Hex(fakeHka) });
    expect((await call(hub, "GET", "/api/me", { key: fakeHka })).status).toBe(401);
  });

  test("DB migration v8 → v9 preserves existing keys and allows re-issuing a revoked custom key", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-hub-mig9-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, "hub.db");
    const { Database } = require("bun:sqlite") as typeof import("bun:sqlite");
    const raw = new Database(dbPath, { create: true });
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 8)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 8");
    const now = new Date().toISOString();
    raw.query("INSERT INTO hub_users (id, email, name, role, webhook_token, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("usr_1", "a@b.test", "A", "member", "wh_1", now, now);
    const hash = sha256Hex("reusable-custom-key");
    raw.query("INSERT INTO hub_api_keys (id, user_id, label, key_prefix, key_hash, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("key_old", "usr_1", "Old", "reusable", hash, now, now);
    raw.close();

    const store = new HubStore(dbPath);
    cleanups.push(() => store.close());
    expect((store.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(HUB_MIGRATIONS.at(-1)!.version);
    expect(store.getApiKey("key_old")?.revokedAt).toBe(now);
    const fresh = store.insertApiKey({ userId: "usr_1", label: "New", prefix: "reusable", hash });
    expect(fresh.id).not.toBe("key_old");
    expect(store.findActiveKeyByHash(hash)?.id).toBe(fresh.id);
    // Inserting a second active key with the same hash still fails at the DB layer.
    expect(() => store.insertApiKey({ userId: "usr_1", label: "Dup", prefix: "reusable", hash })).toThrow();
  });
});

describe("webhook ingress + durable event queue", () => {
  test("personal + shared events, dedupe, poll, ack, and atomic claims across devices", async () => {
    const { hub } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");

    const hook = await call(hub, "POST", `/hooks/${alice.webhookToken}/noscrubs/scrubber.deactivated`, {
      body: { scrubberId: "scr_1", reason: "idle" },
      headers: { "x-helm-dedupe-key": "delivery-1", "x-github-event": "ping", authorization: "Bearer should-not-be-stored" },
    });
    expect(hook.status).toBe(202);
    expect(hook.json).toMatchObject({ ok: true, topic: "noscrubs.scrubber.deactivated", scope: "personal", duplicate: false });

    // Duplicate delivery collapses.
    const dup = await call(hub, "POST", `/hooks/${alice.webhookToken}/noscrubs/scrubber.deactivated`, {
      body: { scrubberId: "scr_1" },
      headers: { "x-helm-dedupe-key": "delivery-1" },
    });
    expect(dup.status).toBe(200);
    expect(dup.json).toMatchObject({ duplicate: true, id: hook.json.id });

    // Topic via ?topic= and default.
    expect((await call(hub, "POST", `/hooks/${alice.webhookToken}?topic=github.push`, { body: { a: 1 } })).json.topic).toBe("github.push");
    expect((await call(hub, "POST", `/hooks/${bob.webhookToken}`, { body: "plain text", headers: { "content-type": "text/plain" } })).json.topic).toBe(
      "default",
    );

    // Org-wide event.
    const org = await call(hub, "POST", `/hooks/org/${hub.orgHookToken}/github/pull_request.opened`, { body: { number: 7 } });
    expect(org.status).toBe(202);
    expect(org.json).toMatchObject({ scope: "shared", topic: "github.pull_request.opened" });
    expect((await call(hub, "POST", "/hooks/org/wrong-token/x", { body: {} })).status).toBe(404);
    expect((await call(hub, "POST", "/hooks/wh_unknown/x", { body: {} })).status).toBe(404);

    // Poll requires a user key + deviceId.
    expect((await call(hub, "GET", "/api/events/poll?deviceId=d1")).status).toBe(401);
    expect((await call(hub, "GET", "/api/events/poll", { key: alice.key })).status).toBe(400);

    const pollA = await call(hub, "GET", "/api/events/poll?deviceId=alice-laptop&afterSeq=0&limit=2", { key: alice.key });
    expect(pollA.status).toBe(200);
    const eventsA = pollA.json.events.map((e: unknown) => HubQueuedEventSchema.parse(e));
    expect(eventsA.map((e: { topic: string }) => e.topic)).toEqual(["noscrubs.scrubber.deactivated", "github.push"]);
    expect(eventsA[0].payload).toEqual({ scrubberId: "scr_1", reason: "idle" });
    expect(eventsA[0].headers["x-github-event"]).toBe("ping");
    expect(eventsA[0].headers.authorization).toBeUndefined();
    expect(eventsA[0].dedupeKey).toBe("delivery-1");
    expect(pollA.json.remainingCount).toBe(1); // the shared org event (bob's personal one is invisible)
    expect(pollA.json.nextSeq).toBe(eventsA[1].seq);

    const pollA2 = await call(hub, "GET", `/api/events/poll?deviceId=alice-laptop&afterSeq=${pollA.json.nextSeq}`, { key: alice.key });
    expect(pollA2.json.events.map((e: { topic: string }) => e.topic)).toEqual(["github.pull_request.opened"]);
    expect(pollA2.json.remainingCount).toBe(0);

    // Ack advances the cursor: a poll with afterSeq=0 now resumes after it.
    const ack = await call(hub, "POST", "/api/events/ack", { key: alice.key, body: { deviceId: "alice-laptop", lastSeq: pollA2.json.nextSeq } });
    expect(ack.json).toMatchObject({ ok: true, lastAckSeq: pollA2.json.nextSeq });
    expect((await call(hub, "GET", "/api/events/poll?deviceId=alice-laptop&afterSeq=0", { key: alice.key })).json.events).toHaveLength(0);
    // Ack never rewinds.
    await call(hub, "POST", "/api/events/ack", { key: alice.key, body: { deviceId: "alice-laptop", lastSeq: 1 } });
    expect((await call(hub, "GET", "/api/events/poll?deviceId=alice-laptop", { key: alice.key })).json.cursor).toBe(pollA2.json.nextSeq);
    // A different device has its own cursor.
    expect((await call(hub, "GET", "/api/events/poll?deviceId=alice-desktop", { key: alice.key })).json.events).toHaveLength(3);

    // Bob sees his personal + the shared event, never Alice's.
    const pollB = await call(hub, "GET", "/api/events/poll?deviceId=bob-laptop", { key: bob.key });
    expect(pollB.json.events.map((e: { topic: string }) => e.topic)).toEqual(["default", "github.pull_request.opened"]);
    expect(pollB.json.events[0].payload).toEqual({ raw: "plain text" });

    // Limit is capped at 100.
    expect((await call(hub, "GET", "/api/events/poll?deviceId=x&limit=5000", { key: bob.key })).status).toBe(200);

    // Atomic claim: two devices race for the same shared event + automation; exactly one wins.
    const sharedId = org.json.id as string;
    const [c1, c2] = await Promise.all([
      call(hub, "POST", `/api/events/${sharedId}/claim`, { key: alice.key, body: { automationId: "pr-triage", deviceId: "alice-laptop" } }),
      call(hub, "POST", `/api/events/${sharedId}/claim`, { key: bob.key, body: { automationId: "pr-triage", deviceId: "bob-laptop" } }),
    ]);
    const r1 = HubEventClaimResponseSchema.parse(c1.json);
    const r2 = HubEventClaimResponseSchema.parse(c2.json);
    expect([r1.claimed, r2.claimed].filter(Boolean)).toHaveLength(1);
    const winner = r1.claimed ? "alice-laptop" : "bob-laptop";
    expect(r1.claimedBy).toBe(winner);
    expect(r2.claimedBy).toBe(winner);
    // Re-claim by the winner is idempotent; a different automation can claim independently.
    const again = await call(hub, "POST", `/api/events/${sharedId}/claim`, {
      key: winner === "alice-laptop" ? alice.key : bob.key,
      body: { automationId: "pr-triage", deviceId: winner },
    });
    expect(again.json.claimed).toBe(true);
    expect(
      (await call(hub, "POST", `/api/events/${sharedId}/claim`, { key: bob.key, body: { automationId: "other-automation", deviceId: "bob-laptop" } })).json.claimed,
    ).toBe(true);
    // Bob cannot claim Alice's personal event.
    expect((await call(hub, "POST", `/api/events/${hook.json.id}/claim`, { key: bob.key, body: { automationId: "m1", deviceId: "b" } })).status).toBe(404);

    const recent = await call(hub, "GET", "/api/events/recent", { key: hub.adminKey });
    expect(recent.json.events).toHaveLength(4);
  });

  test("oversized webhook bodies are rejected", async () => {
    const { hub } = makeHub({ maxWebhookBytes: 64 });
    const alice = await createUser(hub, "alice@example.com");
    expect((await call(hub, "POST", `/hooks/${alice.webhookToken}/x`, { body: { big: "x".repeat(200) } })).status).toBe(413);
  });
});

interface Captured {
  url: string;
  method: string;
  headers: Headers;
  body: string;
}

describe("provider proxy + metering", () => {
  function fakeUpstream() {
    const captured: Captured[] = [];
    const fetchImpl = async (req: Request): Promise<Response> => {
      captured.push({ url: req.url, method: req.method, headers: req.headers, body: await req.text() });
      const url = new URL(req.url);
      if (url.host === "anthropic.fake" && url.pathname === "/v1/messages") {
        if (captured.at(-1)?.body.includes('"stream":true')) {
          return sse([
            'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-5","usage":{"input_tokens":120,"output_tokens":1}}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hel"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"lo"}}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":42}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
        }
        return Response.json({ id: "msg_1", model: "claude-sonnet-4-5", usage: { input_tokens: 1000, output_tokens: 500 } });
      }
      if (url.host === "openai.fake" && url.pathname === "/v1/chat/completions") {
        const sse =
          'data: {"id":"c1","model":"gpt-4o-mini","choices":[{"delta":{"content":"hi"}}]}\n\n' +
          'data: {"id":"c1","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":30,"completion_tokens":7}}\n\n' +
          "data: [DONE]\n\n";
        return new Response(sse, { headers: { "content-type": "text/event-stream; charset=utf-8" } });
      }
      if (url.host === "gemini.fake") {
        return Response.json({ candidates: [], usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 9 }, modelVersion: "gemini-2.5-flash" });
      }
      if (url.host === "groq.fake" && url.pathname === "/openai/v1/audio/transcriptions") {
        return Response.json({ text: "hello world", duration: 12.5, x_groq: { id: "req_1" } });
      }
      if (url.host === "sarvam.fake") {
        return Response.json({ transcript: "namaste" });
      }
      return new Response("not found", { status: 404 });
    };
    return { captured, fetchImpl };
  }

  const BASES = {
    anthropic: "http://anthropic.fake",
    openai: "http://openai.fake",
    gemini: "http://gemini.fake",
    groq: "http://groq.fake/openai",
    sarvam: "http://sarvam.fake",
  };
  const KEYS = { anthropic: "sk-ant-real", openai: "sk-openai-real", gemini: "gm-real", groq: "gsk-real", sarvam: "sv-real" };

  test("forwards LLM + dictation calls with upstream keys, streams SSE, and meters tokens", async () => {
    const { captured, fetchImpl } = fakeUpstream();
    const { hub } = makeHub({ fetch: fetchImpl, upstreamBases: BASES, upstreamKeys: KEYS });
    const alice = await createUser(hub, "alice@example.com");

    // Anthropic JSON (client authenticates with x-api-key like the SDK does).
    const a = await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", {
      headers: { "x-api-key": alice.key, "anthropic-version": "2023-06-01", "content-type": "application/json" },
      body: JSON.stringify({ model: "claude-sonnet-4-5", max_tokens: 10, messages: [] }),
    });
    expect(a.status).toBe(200);
    expect(a.json.usage.input_tokens).toBe(1000);
    const upA = captured.at(-1) as Captured;
    expect(upA.url).toBe("http://anthropic.fake/v1/messages");
    expect(upA.headers.get("x-api-key")).toBe("sk-ant-real");
    expect(upA.headers.get("authorization")).toBeNull();
    expect(upA.body).toContain("claude-sonnet-4-5");

    // Anthropic SSE: passthrough byte-for-byte while extracting cumulative usage.
    const s = await hub.fetch(
      new Request("http://hub.local/proxy/llm/anthropic/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${alice.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-5", stream: true, messages: [] }),
      }),
    );
    expect(s.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await s.text();
    expect(sseText).toContain('"text":"Hel"');
    expect(sseText).toContain("message_stop");

    // OpenAI SSE with a final usage chunk.
    const o = await call(hub, "POST", "/proxy/llm/openai/v1/chat/completions?foo=bar", {
      key: alice.key,
      body: { model: "gpt-4o-mini", stream: true, stream_options: { include_usage: true }, messages: [] },
    });
    expect(o.text).toContain("[DONE]");
    const upO = captured.at(-1) as Captured;
    expect(upO.url).toBe("http://openai.fake/v1/chat/completions?foo=bar");
    expect(upO.headers.get("authorization")).toBe("Bearer sk-openai-real");

    // Gemini: key in x-goog-api-key and ?key= (stripped), model from path.
    const g = await call(hub, "POST", `/proxy/llm/gemini/v1beta/models/gemini-2.5-flash:generateContent?key=${alice.key}`, {
      body: { contents: [] },
    });
    expect(g.status).toBe(200);
    const upG = captured.at(-1) as Captured;
    expect(upG.url).toBe("http://gemini.fake/v1beta/models/gemini-2.5-flash:generateContent");
    expect(upG.headers.get("x-goog-api-key")).toBe("gm-real");

    // Dictation via Groq (multipart) and Sarvam.
    const form = new FormData();
    form.set("model", "whisper-large-v3-turbo");
    form.set("file", new Blob([new Uint8Array([1, 2, 3])], { type: "audio/wav" }), "clip.wav");
    const d = await call(hub, "POST", "/proxy/dictation/groq/v1/audio/transcriptions", { key: alice.key, body: form });
    expect(d.json.text).toBe("hello world");
    const upD = captured.at(-1) as Captured;
    expect(upD.url).toBe("http://groq.fake/openai/v1/audio/transcriptions");
    expect(upD.headers.get("authorization")).toBe("Bearer gsk-real");
    expect(upD.headers.get("content-type")).toContain("multipart/form-data");

    const sv = await call(hub, "POST", "/proxy/dictation/sarvam/speech-to-text", {
      headers: { "api-subscription-key": alice.key, "content-type": "application/json" },
      body: "{}",
    });
    expect(sv.json.transcript).toBe("namaste");
    expect((captured.at(-1) as Captured).headers.get("api-subscription-key")).toBe("sv-real");

    // Hub keys never leak upstream.
    for (const c of captured) expect(JSON.stringify([...c.headers.entries()])).not.toContain(alice.key);

    const usage = await call(hub, "GET", "/api/usage", { key: alice.key });
    expect(usage.status).toBe(200);
    const find = (provider: string, model: string) =>
      usage.json.rows.find((r: { provider: string; model: string }) => r.provider === provider && r.model === model);
    expect(find("anthropic", "claude-sonnet-4-5")).toMatchObject({ kind: "llm", requests: 2, inputTokens: 1120, outputTokens: 542 });
    expect(find("anthropic", "claude-sonnet-4-5").estimatedCostUsd).toBeCloseTo((1120 * 3 + 542 * 15) / 1e6, 8);
    expect(find("openai", "gpt-4o-mini")).toMatchObject({ requests: 1, inputTokens: 30, outputTokens: 7 });
    expect(find("gemini", "gemini-2.5-flash")).toMatchObject({ inputTokens: 11, outputTokens: 9 });
    expect(find("groq", "whisper-large-v3-turbo")).toMatchObject({ kind: "dictation", audioSeconds: 12.5 });
    expect(find("sarvam", "")).toMatchObject({ kind: "dictation", requests: 1 });
    expect(usage.json.quota.usedThisMonth).toBe(1120 + 542 + 37 + 20);

    // Admin sees everyone's usage.
    const adminUsage = await call(hub, "GET", "/api/usage", { key: hub.adminKey });
    expect(adminUsage.json.totals.requests).toBe(6);
    const overview = await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey });
    expect(overview.json.usage.byProvider.length).toBeGreaterThanOrEqual(4);
  });

  test("enforces allowedProviders, monthly token limits (429), and missing upstream keys", async () => {
    const { captured, fetchImpl } = fakeUpstream();
    const { hub } = makeHub({ fetch: fetchImpl, upstreamBases: BASES, upstreamKeys: { anthropic: "sk-ant-real" } });
    const bob = await createUser(hub, "bob@example.com", { allowedProviders: ["anthropic"], monthlyTokenLimit: 1000 });

    const denied = await call(hub, "POST", "/proxy/llm/openai/v1/chat/completions", { key: bob.key, body: { model: "gpt-4o" } });
    expect(denied.status).toBe(403);

    expect((await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { key: bob.key, body: { model: "claude-sonnet-4-5" } })).status).toBe(200);
    // 1500 tokens used ≥ 1000 limit → next call is rejected before reaching upstream.
    const before = captured.length;
    const limited = await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { key: bob.key, body: { model: "claude-sonnet-4-5" } });
    expect(limited.status).toBe(429);
    expect(limited.json).toMatchObject({ type: "hub_quota_exceeded", used: 1500, limit: 1000 });
    expect(captured.length).toBe(before);

    // Raising the limit unblocks.
    await call(hub, "PATCH", `/api/admin/users/${bob.userId}`, { key: hub.adminKey, body: { monthlyTokenLimit: 10_000 } });
    expect((await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { key: bob.key, body: { model: "x" } })).status).toBe(200);

    // No upstream key configured for openai → 503 (for an unrestricted user).
    const carol = await createUser(hub, "carol@example.com");
    expect((await call(hub, "POST", "/proxy/llm/openai/v1/chat/completions", { key: carol.key, body: {} })).status).toBe(503);
    expect((await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", { body: {} })).status).toBe(401);
  });
});

describe("external CLIProxyAPI removal & standalone Docker deployment", () => {
  test("GET /api/admin/cliproxy/status is removed (404) and /api/admin/overview omits cliProxy", async () => {
    const { hub } = makeHub({ upstreamKeys: { groq: "gsk" } });
    expect((await call(hub, "GET", "/api/admin/cliproxy/status", { key: hub.adminKey })).status).toBe(404);
    const overview = await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey });
    expect(overview.status).toBe(200);
    expect(overview.json).not.toHaveProperty("cliProxy");
    expect(overview.json.directProviders).toEqual(["groq"]);
  });

  test("deploy/hub contains no external cliproxyapi service, env vars, or example yaml", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..", "..");
    const compose = readFileSync(join(repoRoot, "deploy/hub/docker-compose.yml"), "utf8");
    const envExample = readFileSync(join(repoRoot, "deploy/hub/.env.example"), "utf8");
    expect(existsSync(join(repoRoot, "deploy/hub/cliproxyapi.example.yaml"))).toBe(false);
    expect(existsSync(join(repoRoot, "deploy/hub/cliproxyapi.yaml.example"))).toBe(false);
    for (const forbidden of ["cliproxyapi", "HELM_HUB_CLIPROXY_", "CLIPROXY_API_KEY", "CLIPROXY_MANAGEMENT_KEY", "cliproxy-auth", "depends_on"]) {
      expect(compose).not.toContain(forbidden);
      expect(envExample).not.toContain(forbidden);
    }
    expect(compose).toContain("helm-hub:");
    expect(compose).toContain("helm-hub-data:/data");
  });

  const hasDockerCompose = (() => {
    try {
      return Bun.which("docker") !== null && Bun.spawnSync(["docker", "compose", "version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;
    } catch {
      return false;
    }
  })();

  test.skipIf(!hasDockerCompose)("deploy/hub/docker-compose.yml passes `docker compose config` with standalone helm-hub", () => {
    const repoRoot = join(import.meta.dir, "..", "..", "..", "..");
    const r = Bun.spawnSync(["docker", "compose", "-f", join(repoRoot, "deploy/hub/docker-compose.yml"), "--env-file", join(repoRoot, "deploy/hub/.env.example"), "config", "--format", "json"], {
      stdout: "pipe",
      stderr: "pipe",
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "/tmp" },
    });
    expect(r.stderr.toString()).not.toContain("error");
    expect(r.exitCode).toBe(0);
    const config = JSON.parse(r.stdout.toString()) as Json;
    expect(Object.keys(config.services)).toEqual(["helm-hub"]);
    expect(config.services.cliproxyapi).toBeUndefined();
    const hubSvc = config.services["helm-hub"];
    expect(hubSvc.environment.HELM_HUB_CLIPROXY_URL).toBeUndefined();
    expect(hubSvc.environment.HELM_HUB_HOST).toBe("0.0.0.0");
    expect(hubSvc.build.dockerfile).toBe("packages/hub/Dockerfile");
    expect(hubSvc.depends_on).toBeUndefined();
    expect(Object.keys(config.volumes)).toEqual(["helm-hub-data"]);
    expect(Object.keys(hubSvc.networks)).toEqual(["helm-net"]);
  });
});

describe("telemetry + issues + dashboard", () => {
  const run = (over: Partial<HubAutomationRunReport> = {}): HubAutomationRunReport => ({
    runId: `run_${Math.random().toString(36).slice(2)}`,
    automationId: "pr-triage",
    automationName: "PR triage",
    deviceId: "alice-laptop",
    triggerKind: "webhook",
    status: "ok",
    startedAt: new Date().toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: 120,
    mcpCalls: 3,
    rowsReturned: 10,
    sqlCount: 4,
    nPlusOneWarnings: [],
    ...over,
  });

  test("automation run telemetry", async () => {
    const { hub } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const r1 = run({ userId: "usr_spoofed" });
    const r2 = run({
      status: "error",
      error: "boom",
      nPlusOneWarnings: [{ serverId: "linear", tool: "get_issue", count: 25, source: "client_loop", message: "get_issue called 25×" }],
    });
    const post = await call(hub, "POST", "/api/telemetry/runs", { key: alice.key, body: { runs: [r1, r2] } });
    expect(post.status).toBe(201);
    expect(post.json).toMatchObject({ accepted: 2, duplicates: 0 });
    expect((await call(hub, "POST", "/api/telemetry/runs", { key: alice.key, body: r1 })).json).toMatchObject({ accepted: 0, duplicates: 1 });
    await call(hub, "POST", "/api/telemetry/runs", { key: bob.key, body: [run({ automationId: "standup" })] });
    expect((await call(hub, "POST", "/api/telemetry/runs", { key: alice.key, body: { runId: "x" } })).status).toBe(400);

    const mine = await call(hub, "GET", "/api/telemetry/runs", { key: alice.key });
    expect(mine.json.runs).toHaveLength(2);
    expect(mine.json.runs.every((r: { userId: string }) => r.userId === alice.userId)).toBe(true);
    const all = await call(hub, "GET", "/api/telemetry/runs?automationId=pr-triage", { key: hub.adminKey });
    expect(all.json.runs).toHaveLength(2);

    const overview = await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey });
    expect(overview.json).toMatchObject({ nPlusOneWarnings: 1, users: { total: 2 }, runs: { last7d: 3, errorsLast7d: 1, nPlusOneRunsLast7d: 1 } });
    expect(overview.json.automations.summaries.find((m: { automationId: string }) => m.automationId === "pr-triage")).toMatchObject({ runs: 2, errors: 1, nPlusOneWarnings: 1 });
  });

  test("issues CRUD", async () => {
    const { hub } = makeHub();
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const created = await call(hub, "POST", "/api/issues", {
      key: alice.key,
      body: {
        kind: "backend_n_plus_one",
        severity: "high",
        title: "Linear get_issue N+1",
        description: "25 calls per run",
        automationId: "pr-triage",
        mcpServerId: "linear",
        mcpTool: "get_issue",
        deviceId: "alice-laptop",
        attachments: [{ name: "trace.json", contentType: "application/json", content: '{"calls":25}' }],
      },
    });
    expect(created.status).toBe(201);
    const issue = IssueReportSchema.parse(created.json.issue);
    expect(issue).toMatchObject({ status: "open", userId: alice.userId, deviceId: "alice-laptop", syncedToHub: true });
    expect(issue.attachments[0]?.content).toBe('{"calls":25}');

    // Pod re-sync with a stable id is idempotent.
    const synced = await call(hub, "POST", "/api/issues", {
      key: alice.key,
      body: { id: "iss_local_1", kind: "feature_request", severity: "low", title: "Dark mode", description: "" },
    });
    expect(synced.json.issue.id).toBe("iss_local_1");
    await call(hub, "POST", "/api/issues", {
      key: alice.key,
      body: { id: "iss_local_1", kind: "feature_request", severity: "medium", title: "Dark mode please", description: "" },
    });
    const mine = (await call(hub, "GET", "/api/issues", { key: alice.key })).json.issues;
    expect(mine.find((i: { id: string }) => i.id === "iss_local_1")).toMatchObject({ title: "Dark mode please", severity: "medium" });
    // Another user cannot hijack that id.
    expect(
      (await call(hub, "POST", "/api/issues", { key: bob.key, body: { id: "iss_local_1", kind: "helm_bug", severity: "low", title: "x", description: "" } }))
        .status,
    ).toBe(409);
    expect((await call(hub, "POST", "/api/issues", { key: alice.key, body: { kind: "nope", severity: "low", title: "x", description: "" } })).status).toBe(400);

    expect((await call(hub, "GET", "/api/issues", { key: bob.key })).json.issues).toHaveLength(0);
    expect((await call(hub, "GET", "/api/issues", { key: hub.adminKey })).json.issues).toHaveLength(2);

    const ackd = await call(hub, "PATCH", `/api/issues/${issue.id}`, { key: hub.adminKey, body: { status: "acknowledged" } });
    expect(ackd.json.issue.status).toBe("acknowledged");
    expect((await call(hub, "PATCH", `/api/issues/${issue.id}`, { key: hub.adminKey, body: { status: "bogus" } })).status).toBe(400);
    expect((await call(hub, "PATCH", `/api/issues/${issue.id}`, { key: bob.key, body: { status: "resolved" } })).status).toBe(404);
    expect((await call(hub, "GET", "/api/issues?status=open", { key: hub.adminKey })).json.issues).toHaveLength(1);
    expect((await call(hub, "GET", "/api/admin/overview", { key: hub.adminKey })).json.issues).toEqual({ open: 1, acknowledged: 1, resolved: 0 });
  });

  test("dashboard is served as self-contained HTML", async () => {
    const { hub } = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(res.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(res.text).toContain("<title>Helm Hub</title>");
    expect(res.text).toContain("sessionStorage");
    expect(res.text).toContain(USAGE_DASHBOARD_SCRIPT);
    expect(res.text).toContain(TEMPLATE_FORM_SCRIPT);
    expect(res.text).not.toMatch(/<script[^>]+src=/);
    expect(res.text).not.toContain("${");
    // The inline script must at least parse.
    const script = /<script>([\s\S]*)<\/script>/.exec(res.text)?.[1] ?? "";
    expect(() => new Function(script)).not.toThrow();
    expect((await call(hub, "GET", "/healthz")).json).toMatchObject({ ok: true, service: "helm-hub" });
  });
});

describe("master template", () => {
  test("GET /api/template is readable by any key; PUT /api/admin/template is admin-only, validated, and persisted", async () => {
    const { hub, dir } = makeHub();
    const member = await createUser(hub, "member@example.com");
    const admin = await createUser(hub, "lead@example.com", { role: "admin" });

    expect((await call(hub, "GET", "/api/template")).status).toBe(401);
    expect((await call(hub, "GET", "/api/template", { key: member.key })).json).toEqual({ template: null });

    // Members cannot write; unauthenticated callers cannot either.
    expect((await call(hub, "PUT", "/api/admin/template", { key: member.key, body: STARTER_MASTER_TEMPLATE })).status).toBe(403);
    expect((await call(hub, "PUT", "/api/admin/template", { body: STARTER_MASTER_TEMPLATE })).status).toBe(401);

    // Validation errors come back as 400 with Zod issues, and nothing is stored.
    const bad = await call(hub, "PUT", "/api/admin/template", {
      key: hub.adminKey,
      body: { webApps: [{ id: "x", name: "X", url: "not a url" }], routingRules: [{ id: "", name: "", source: "slack", pattern: "**" }] },
    });
    expect(bad.status).toBe(400);
    expect(bad.json.issues.map((i: { path: unknown[] }) => i.path.join("."))).toEqual(expect.arrayContaining(["webApps.0.url", "routingRules.0.id"]));
    expect(hub.store.getSetting(MASTER_TEMPLATE_SETTING_KEY)).toBeUndefined();
    expect((await call(hub, "PUT", "/api/admin/template", { key: hub.adminKey, body: "{nope", headers: { "content-type": "application/json" } })).status).toBe(400);

    // Admin users (not just the bootstrap key) may publish; defaults fill in and updatedAt is stamped.
    const saved = await call(hub, "PUT", "/api/admin/template", {
      key: admin.key,
      body: { name: "Acme Onboarding", webApps: [{ id: "chat", name: "Chat", url: "https://chat.example.com" }], extraneous: true },
    });
    expect(saved.status).toBe(200);
    const template = HubMasterTemplateSchema.parse(saved.json.template);
    expect(template).toMatchObject({ name: "Acme Onboarding", version: "1.0.0", routingRules: [], memory: { facts: [], workingBlocks: [] } });
    expect(saved.json.template).not.toHaveProperty("extraneous");
    expect(Date.parse(template.updatedAt ?? "")).toBeGreaterThan(0);

    const read = await call(hub, "GET", "/api/template", { key: member.key });
    expect(read.status).toBe(200);
    expect(read.json.template).toEqual(saved.json.template);

    // The starter example the dashboard offers is itself a valid template.
    const starter = await call(hub, "PUT", "/api/admin/template", { key: hub.adminKey, body: STARTER_MASTER_TEMPLATE });
    expect(starter.status).toBe(200);
    expect(starter.json.template.mcpServers[0].requiredSecrets[0]).toMatchObject({ key: "github_token", target: "header", prefix: "Bearer " });

    // Persisted across restarts in hub_settings.
    await hub.close();
    const again = createHubServer({ dataDir: dir, env: {}, log: () => {} });
    cleanups.push(() => again.close());
    const reread = await call(again, "GET", "/api/template", { key: member.key });
    expect(reread.json.template.name).toBe("Workspace Template");
    expect(reread.json.template.webApps).toHaveLength(3);
  });

  test("dashboard ships a Master Template tab with the starter example inline", async () => {
    const { hub } = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    const json = /<script id="helm-starter-template" type="application\/json">([^<]*)<\/script>/.exec(res.text)?.[1] ?? "";
    expect(HubMasterTemplateSchema.safeParse(JSON.parse(json)).success).toBe(true);
  });
});

describe("master template schema-driven form", () => {
  const form = loadTemplateSchemaForm();

  test("dashboard embeds the template schema", async () => {
    const { hub } = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    const json = /<script id="helm-template-schema" type="application\/json">([^<]*)<\/script>/.exec(res.text)?.[1] ?? "";
    expect(JSON.parse(json)).toEqual(getHubMasterTemplateJsonSchema());
  });

  test("renders every section of the real template from the schema (no field list)", () => {
    const schema = getHubMasterTemplateJsonSchema();
    const lay = form.layout(schema);
    expect(lay.general).toEqual(["version", "name", "description", "proxyLlm"]); // updatedAt is readOnly
    const props = Object.keys((schema as { properties: object }).properties);
    expect([...lay.general, ...lay.sections, "updatedAt"].sort()).toEqual([...props].sort());

    const draft = JSON.parse(JSON.stringify(STARTER_MASTER_TEMPLATE));
    const html = form.renderForm(schema, draft, { isItemOpen: () => true });
    for (const key of ["webApps.0.url", "routingRules.0.pattern", "mcpServers.0.requiredSecrets.0.key", "memory.facts.0.content", "dictation.defaultProvider", "onboardingSteps.3.kind"]) {
      expect(html).toContain(`data-sf-path="${key}"`);
    }
    expect(html).toContain('data-sf-tags="dictation.dictionaryWords"');
    expect(html).toContain("+ Add MCP Server");
    expect(html).toContain('<datalist id="sf-dl-routingRules_0_source">');
    expect(html).toContain("Enable OAuth 2.1");
    expect(html).not.toContain('data-sf-path="updatedAt"');
    // visibleWhen: an http server shows url / oauth, not command / args.
    expect(html).toContain('data-sf-path="mcpServers.0.url"');
    expect(html).not.toContain('data-sf-path="mcpServers.0.command"');
    draft.mcpServers[0].transport = "stdio";
    const stdio = form.renderForm(schema, draft, { isItemOpen: () => true });
    expect(stdio).toContain('data-sf-path="mcpServers.0.command"');
    expect(stdio).not.toContain('data-sf-path="mcpServers.0.url"');

    // Validation issues land on the offending field and flag its item + section.
    const errors = form.issueMap([{ path: ["routingRules", 0, "pattern"], message: "pattern is required" }]);
    const withErr = form.renderForm(schema, JSON.parse(JSON.stringify(STARTER_MASTER_TEMPLATE)), { errors, isItemOpen: () => true });
    expect(withErr).toMatch(/sf-has-err" data-sf-field="routingRules\.0\.pattern"/);
    expect(withErr).toContain("pattern is required");
    expect(withErr).toMatch(/class="sf-item open sf-has-err" data-sf-item="routingRules\.0"/);
  });

  test("defaults and pruning produce schema-valid templates and keep unknown fields", () => {
    const schema = getHubMasterTemplateJsonSchema();
    const blank = form.defaultFor(schema, schema);
    expect(HubMasterTemplateSchema.safeParse(blank).success).toBe(true);
    expect(form.defaultFor(form.schemaAt(schema, ["mcpServers", 0]), schema)).toEqual({ id: "", name: "", transport: "http" });

    const draft = {
      ...JSON.parse(JSON.stringify(STARTER_MASTER_TEMPLATE)),
      futureFlag: { keep: true },
      mcpServers: [{ id: "db", name: "DB", transport: "stdio", command: "db-mcp", url: "https://stale.example.com", args: ["--ro", " "] }],
      routingRules: [{ id: "r", name: "R", source: "slack", pattern: "**", priority: "" }],
    };
    const pruned = form.prune(draft, schema, schema);
    expect(pruned.mcpServers[0]).toEqual({ id: "db", name: "DB", transport: "stdio", command: "db-mcp", args: ["--ro"] });
    expect(pruned.routingRules[0]).not.toHaveProperty("priority");
    expect(pruned.futureFlag).toEqual({ keep: true });
    expect(HubMasterTemplateSchema.safeParse(pruned).success).toBe(true);
  });

  test("anti-drift: brand-new fields and sections are handled with zero form changes", () => {
    const Future = HubMasterTemplateSchema.extend({
      ownerTeam: z.string().min(1).optional().meta({ title: "Owner team", description: "Who maintains this template" }),
      strictMode: z.boolean().optional().meta({ title: "Strict mode" }),
      maxSeats: z.number().int().min(1).max(500).optional(),
      billing: z.object({
        plan: z.enum(["free", "pro", "enterprise"]),
        notes: z.string().max(4000).optional(),
        contacts: z.array(z.string()).default([]),
      }).optional(),
      playbooks: z.array(z.object({
        id: z.string().min(1),
        title: z.string().min(1),
        steps: z.array(z.object({ text: z.string().min(1), done: z.boolean().optional() })).default([]),
        link: z.url().optional(),
      })).default([]).meta({ title: "Playbooks", "x-ui": { itemLabel: "Playbook", summaryFields: ["title"] } }),
    });
    const schema = z.toJSONSchema(Future, { target: "draft-2020-12", unrepresentable: "any" });
    const lay = form.layout(schema);
    expect(lay.general).toEqual(expect.arrayContaining(["ownerTeam", "strictMode", "maxSeats"]));
    expect(lay.sections).toEqual(expect.arrayContaining(["billing", "playbooks"]));
    expect(form.kindOf(form.schemaAt(schema, ["billing", "plan"]), schema)).toBe("select");
    expect(form.kindOf(form.schemaAt(schema, ["billing", "notes"]), schema)).toBe("textarea");
    expect(form.kindOf(form.schemaAt(schema, ["billing", "contacts"]), schema)).toBe("tags");
    expect(form.kindOf(form.schemaAt(schema, ["playbooks", 0, "link"]), schema)).toBe("url");
    expect(form.kindOf(form.schemaAt(schema, ["maxSeats"]), schema)).toBe("integer");

    const draft = form.defaultFor(schema, schema) as Record<string, any>;
    draft.ownerTeam = "Platform";
    draft.strictMode = true;
    draft.billing = { plan: "pro", notes: "", contacts: ["ops@example.com"] };
    draft.playbooks.push({ ...(form.defaultFor(form.schemaAt(schema, ["playbooks", 0]), schema) as object), id: "p1", title: "Incident", steps: [{ text: "Page on-call" }] });
    const html = form.renderForm(schema, draft, { isItemOpen: () => true });
    for (const key of ["ownerTeam", "strictMode", "maxSeats", "billing.plan", "billing.notes", "playbooks.0.title", "playbooks.0.steps.0.text", "playbooks.0.link"]) {
      expect(html).toContain(`data-sf-path="${key}"`);
    }
    expect(html).toContain('data-sf-tags="billing.contacts"');
    expect(html).toContain("+ Add Playbook");
    expect(html).toContain('href="#sf-sec-playbooks"');
    const pruned = form.prune(draft, schema, schema);
    expect(pruned.billing).toEqual({ plan: "pro", contacts: ["ops@example.com"] });
    expect(Future.safeParse(pruned).success).toBe(true);
  });

  test("resolves $ref / $defs and nullable anyOf schemas", () => {
    const schema = {
      type: "object",
      properties: { owner: { $ref: "#/$defs/Person" }, people: { type: "array", items: { $ref: "#/$defs/Person" } }, nick: { anyOf: [{ type: "string" }, { type: "null" }] } },
      $defs: { Person: { type: "object", title: "Person", properties: { name: { type: "string", minLength: 1 }, site: { type: "string", format: "uri" } }, required: ["name"] } },
    };
    expect(form.layout(schema)).toEqual({ general: ["nick"], sections: ["owner", "people"] });
    expect(form.kindOf(form.schemaAt(schema, ["people", 0, "site"]), schema)).toBe("url");
    expect(form.itemLabelOf(form.schemaAt(schema, ["people"]), schema)).toBe("Person");
    const html = form.renderForm(schema, { owner: { name: "A" }, people: [{ name: "B" }] }, { isItemOpen: () => true });
    expect(html).toContain('data-sf-path="owner.name"');
    expect(html).toContain('data-sf-path="people.0.site"');
  });
});

describe("git smart HTTP", () => {
  async function git(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const proc = Bun.spawn(["git", ...args], {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: cwd,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "/bin/false",
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    const [code, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
    return { code, stdout, stderr };
  }

  test("clone → commit → push → re-clone round-trip, with per-user access control", async () => {
    const { hub } = makeHub({ publicUrl: undefined });
    const server = hub.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${server.port}`;
    expect(hub.ctx.publicUrl).toBe(base);
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const work = mkdtempSync(join(tmpdir(), "helm-hub-git-"));
    cleanups.push(() => rmSync(work, { recursive: true, force: true }));

    const me = await call(hub, "GET", "/api/me", { key: alice.key });
    expect(me.json.gitUserRepoUrl).toBe(`${base}/git/users/${alice.userId}.git`);
    const authed = (url: string, key: string) => url.replace("http://", `http://x:${key}@`);

    // No credentials → 401 challenge.
    const anon = await fetch(`${base}/git/users/${alice.userId}.git/info/refs?service=git-upload-pack`);
    expect(anon.status).toBe(401);
    expect(anon.headers.get("www-authenticate")).toContain("Basic");

    const clone = await git(["clone", authed(me.json.gitUserRepoUrl, alice.key), "a"], work);
    expect(clone.code, clone.stderr).toBe(0);
    const repo = join(work, "a");
    writeFileSync(join(repo, "automation.json"), JSON.stringify({ id: "pr-triage", name: "PR triage", kind: "headless" }));
    expect((await git(["add", "."], repo)).code).toBe(0);
    expect((await git(["commit", "-m", "add automation"], repo)).code).toBe(0);
    const push = await git(["push", "origin", "HEAD:main"], repo);
    expect(push.code, push.stderr).toBe(0);

    const clone2 = await git(["clone", authed(me.json.gitUserRepoUrl, alice.key), "a2"], work);
    expect(clone2.code, clone2.stderr).toBe(0);
    expect(JSON.parse(readFileSync(join(work, "a2", "automation.json"), "utf8")).id).toBe("pr-triage");
    expect((await git(["log", "--format=%s"], join(work, "a2"))).stdout.trim()).toBe("add automation");

    // Bob cannot read Alice's private repo; the admin key can.
    const denied = await git(["clone", authed(me.json.gitUserRepoUrl, bob.key), "b"], work);
    expect(denied.code).not.toBe(0);
    const viaAdmin = await git(["clone", authed(me.json.gitUserRepoUrl, hub.adminKey), "adm"], work);
    expect(viaAdmin.code, viaAdmin.stderr).toBe(0);

    // Shared org repo: Bob pushes, Alice reads.
    const orgUrl = me.json.gitOrgRepoUrl as string;
    expect((await git(["clone", authed(orgUrl, bob.key), "org-b"], work)).code).toBe(0);
    const orgRepo = join(work, "org-b");
    writeFileSync(join(orgRepo, "README.md"), "shared automations\n");
    await git(["add", "."], orgRepo);
    await git(["commit", "-m", "init shared"], orgRepo);
    const orgPush = await git(["push", "origin", "HEAD:main"], orgRepo);
    expect(orgPush.code, orgPush.stderr).toBe(0);
    expect((await git(["clone", authed(orgUrl, alice.key), "org-a"], work)).code).toBe(0);
    expect(readFileSync(join(work, "org-a", "README.md"), "utf8")).toBe("shared automations\n");

    // Unknown user repo / bad paths.
    expect((await fetch(`${base}/git/users/usr_NOPE.git/info/refs?service=git-upload-pack`, { headers: { authorization: `Bearer ${hub.adminKey}` } })).status).toBe(404);
    expect((await fetch(`${base}/git/users/${alice.userId}.git/config`, { headers: { authorization: `Bearer ${alice.key}` } })).status).toBe(404);
  }, 30_000);

  test("org repo can be made read-only for members", async () => {
    const { hub } = makeHub({ orgRepoWritable: false });
    const alice = await createUser(hub, "alice@example.com");
    const res = await call(hub, "GET", "/git/org/shared.git/info/refs?service=git-receive-pack", { key: alice.key });
    expect(res.status).toBe(403);
    const read = await call(hub, "GET", "/git/org/shared.git/info/refs?service=git-upload-pack", { key: alice.key });
    expect(read.status).toBe(200);
    expect(read.headers.get("content-type")).toBe("application/x-git-upload-pack-advertisement");
  });
});
