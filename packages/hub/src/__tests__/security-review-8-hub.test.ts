import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { issueApiKey } from "../auth";
import { renderDashboardHtml } from "../dashboard";
import { HUB_MIGRATIONS, HubStore, sanitizeProviderAccount } from "../db";
import { buildCodexForwardRequest } from "../providers/codex";
import { extractChatKey, parseRestDecision } from "../providers/pool";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { call, createUser } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeTempDir(prefix = "helm-r8-hub-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeHub(opts: Partial<HubServerOptions> & { dataDir?: string } = {}): HubServer {
  const dataDir = opts.dataDir ?? makeTempDir();
  const hub = createHubServer({
    dataDir,
    publicUrl: "https://hub.test",
    env: {},
    log: () => {},
    finishAnswersMs: 500,
    ...opts,
  });
  cleanups.push(() => hub.close());
  return hub;
}

function buildDbAtVersion22(dbPath: string): Database {
  const db = new Database(dbPath, { create: true, strict: true });
  db.exec("PRAGMA foreign_keys = ON");
  for (const m of HUB_MIGRATIONS.filter((x) => x.version <= 22)) {
    if (m.foreignKeysOff) db.exec("PRAGMA foreign_keys = OFF");
    db.exec(m.sql);
    db.exec(`PRAGMA user_version = ${m.version}`);
    if (m.foreignKeysOff) db.exec("PRAGMA foreign_keys = ON");
  }
  return db;
}

function insertV22Account(
  raw: Database,
  row: {
    id: string;
    providerId: string;
    kind?: string;
    label?: string;
    email?: string | null;
    accountId?: string | null;
    accessToken?: string;
    refreshToken?: string | null;
    metadataJson?: string;
    quotaJson?: string | null;
    disabled?: number;
  },
) {
  raw
    .query(
      `INSERT INTO hub_provider_accounts (
         id, provider_id, kind, label, email, account_id, project_id, plan_type,
         access_token, refresh_token, expires_at, metadata_json, quota_json, quota_updated_at,
         last_used_at, last_error, disabled, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      row.id,
      row.providerId,
      row.kind ?? "subscription",
      row.label ?? row.id,
      row.email ?? `${row.id}@example.com`,
      row.accountId ?? `acct_${row.id}`,
      null,
      "pro",
      row.accessToken ?? `at_${row.id}`,
      row.refreshToken ?? `rt_${row.id}`,
      "2028-01-01T00:00:00.000Z",
      row.metadataJson ?? "{}",
      row.quotaJson ?? null,
      row.quotaJson ? "2026-06-01T00:00:00.000Z" : null,
      null,
      null,
      row.disabled ?? 0,
      "2026-01-01T00:00:00.000Z",
      "2026-01-01T00:00:00.000Z",
    );
}

describe("Round 8 Hub security review — failing proofs (R8-F1..R8-F5)", () => {
  test("R8-F1a [CRITICAL]: Migration 23 must not grant a user allowed only codex-sandbox access to codex-exec's account or URL", async () => {
    const dir = makeTempDir("helm-r8-f1a-");
    const dbPath = join(dir, "hub.db");
    const raw = buildDbAtVersion22(dbPath);
    raw.exec(`
      INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, created_at, updated_at)
      VALUES ('usr_alice', 'alice@example.com', 'Alice', 'person', 'wt_alice', '["codex-sandbox"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_sandbox', 'codex-sandbox', 'Sandbox Codex', 'codex', 1, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_exec', 'codex-exec', 'Exec Codex', 'codex', 1, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
    `);
    insertV22Account(raw, {
      id: "acc_sandbox",
      providerId: "prv_sandbox",
      accessToken: "at_sandbox_only",
      accountId: "acct_sandbox",
    });
    insertV22Account(raw, {
      id: "acc_exec",
      providerId: "prv_exec",
      accessToken: "at_exec_restricted",
      accountId: "acct_exec",
    });
    raw.close();

    const seenTokens: string[] = [];
    const hub = makeHub({
      dataDir: dir,
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const auth = req.headers.get("authorization") ?? "";
        seenTokens.push(auth);
        if (auth === "Bearer at_sandbox_only") {
          return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "60" },
          });
        }
        return new Response(
          JSON.stringify({ id: "resp_1", model: "gpt-5.3-codex", output: [], usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const aliceKey = issueApiKey(hub.store, "usr_alice", "alice-dev").key;
    // Alice was ONLY allowed `codex-sandbox` before migration 23; she must NOT be able to hit `/p/codex-exec`
    // nor fail over onto `acc_exec`.
    const execRes = await call(hub, "POST", "/p/codex-exec/v1/responses", {
      key: aliceKey,
      body: { model: "gpt-5.3-codex", input: "hi" },
    });
    expect(execRes.status).toBe(403);
    expect(seenTokens).not.toContain("Bearer at_exec_restricted");
  });

  test("R8-F1b [CRITICAL]: Migration 23 must not enable live access for a user whose ONLY allowed connection was disabled", async () => {
    const dir = makeTempDir("helm-r8-f1b-");
    const dbPath = join(dir, "hub.db");
    const raw = buildDbAtVersion22(dbPath);
    raw.exec(`
      INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, created_at, updated_at)
      VALUES ('usr_bob', 'bob@example.com', 'Bob', 'person', 'wt_bob', '["codex-paused"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_paused', 'codex-paused', 'Paused Codex', 'codex', 0, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_live', 'codex-live', 'Live Codex', 'codex', 1, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
    `);
    insertV22Account(raw, { id: "acc_paused", providerId: "prv_paused", accessToken: "at_paused", accountId: "acct_paused" });
    insertV22Account(raw, { id: "acc_live", providerId: "prv_live", accessToken: "at_live", accountId: "acct_live" });
    raw.close();

    const hub = makeHub({
      dataDir: dir,
      fetch: async () =>
        new Response(
          JSON.stringify({ id: "resp_1", model: "gpt-5.3-codex", output: [], usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });

    const bobKey = issueApiKey(hub.store, "usr_bob", "bob-dev").key;
    // Before migration 23, Bob had NO enabled Codex connection. After migration 23, he must STILL be denied.
    const res = await call(hub, "POST", "/p/codex/v1/responses", {
      key: bobKey,
      body: { model: "gpt-5.3-codex", input: "hello" },
    });
    expect(res.status).toBe(403);
  });

  test("R8-F2 [HIGH]: Free-text 429 error body echoing 'reset in 29d' must not rest a shared company account for 29 days for every user", async () => {
    const t0 = Date.now();
    const decision = parseRestDecision({
      providerType: "claude",
      model: "claude-sonnet-4-6",
      headers: new Headers(),
      bodyText: JSON.stringify({ error: { message: "Request rejected for tag 'reset in 29d': rate limit exceeded" } }),
      nowMs: t0,
    });
    const decisionMs = Date.parse(decision.until) - t0;

    let callNum = 0;
    const hub = makeHub({
      fetch: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("/api/oauth/usage")) {
          return new Response(
            JSON.stringify({ five_hour: { utilization: 20, resets_at: new Date(Date.now() + 3600_000).toISOString() } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        callNum++;
        if (callNum === 1) {
          return new Response(
            JSON.stringify({ error: { message: "Model 'reset in 29d' rate limited" } }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        if (callNum === 2) {
          return new Response(
            JSON.stringify({ error: { message: "Unknown model 'reset in 29d' does not exist" } }),
            { status: 429, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({ id: "msg_ok", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const prov = hub.store.createProvider({ slug: "claude", name: "Claude", type: "claude", enabled: true });
    const acc = hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "Company Claude",
      accessToken: "at_shared",
      refreshToken: "rt_shared",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });

    await call(hub, "POST", "/p/claude/v1/messages", {
      key: alice.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });

    const afterCall = Date.now();
    const refreshedAcc = hub.store.getProviderAccount(acc.id)!;
    const restMs = refreshedAcc.cooldownUntil ? Date.parse(refreshedAcc.cooldownUntil) - afterCall : 0;
    // Free-text error messages without a structured Retry-After / vendor quota reset header are bounded at <= 1 hour, never 29 days.
    expect(decisionMs).toBeLessThanOrEqual(60 * 60_000);
    expect(restMs).toBeLessThanOrEqual(60 * 60_000);

    // Background 15-minute quota recheck ends the >15m rest early once quota shows room.
    hub.ctx.recheckRestingAccounts?.(afterCall + 15 * 60_000 + 1_000);
    await Bun.sleep(40);
    expect(hub.store.getProviderAccount(acc.id)?.cooldownUntil).toBeNull();

    // Request-dependent 429 (unknown model) never rests the account, so Bob immediately succeeds.
    const badModelRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: alice.key,
      body: { model: "reset-in-29d", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });
    expect(badModelRes.status).toBe(429);
    expect(hub.store.getProviderAccount(acc.id)?.cooldownUntil).toBeNull();

    const bobRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: bob.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });
    expect(bobRes.status).toBe(200);
  });

  test("R8-F3 [HIGH]: One user flooding distinct x-helm-chat IDs (including 400s) must not unboundedly bloat hub_chat_accounts or skew balancing for another user", async () => {
    const pickedForBob: string[] = [];
    const hub = makeHub({
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const auth = req.headers.get("authorization") ?? "";
        const bodyText = await req.text();
        if (bodyText.includes("force-400")) {
          return new Response(JSON.stringify({ error: { message: "bad request" } }), {
            status: 400,
            headers: { "content-type": "application/json" },
          });
        }
        pickedForBob.push(auth);
        return new Response(
          JSON.stringify({ id: "msg_1", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const prov = hub.store.createProvider({ slug: "claude", name: "Claude", type: "claude", enabled: true });

    // Account A has MORE room (75%) than Account B (70%), polled 5s ago.
    const nowIso = new Date(Date.now() - 5_000).toISOString();
    const resetIso = new Date(Date.now() + 3600_000).toISOString();
    const accA = hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "Acc A (75% room)",
      accessToken: "at_a",
      refreshToken: "rt_a",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    hub.store.updateProviderAccountQuota(
      accA.id,
      { fetchedAt: nowIso, source: "poll", windows: [{ name: "5h", usedPercent: 25, remainingPercent: 75, resetAt: resetIso }] },
      nowIso,
    );
    const accB = hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "Acc B (70% room)",
      accessToken: "at_b",
      refreshToken: "rt_b",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    hub.store.updateProviderAccountQuota(
      accB.id,
      { fetchedAt: nowIso, source: "poll", windows: [{ name: "5h", usedPercent: 30, remainingPercent: 70, resetAt: resetIso }] },
      nowIso,
    );

    // Alice sends just 2 distinct chat IDs that BOTH fail with HTTP 400 — neither created a real chat,
    // yet recordNewAssignment ran BEFORE upstream responded, applying -6 penalty to Acc A (75 -> 69 < 70)!
    for (let i = 0; i < 2; i++) {
      await call(hub, "POST", "/p/claude/v1/messages", {
        key: alice.key,
        headers: { "x-helm-chat": `flood-400-${i}` },
        body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "force-400" }] },
      });
    }

    // Bob now sends a legitimate request: Account A has 75% real room vs Account B's 70%, so Bob MUST get Account A.
    await call(hub, "POST", "/p/claude/v1/messages", {
      key: bob.key,
      headers: { "x-helm-chat": "bob-real-chat" },
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hello" }] },
    });

    // Also verify Alice cannot insert more than 20,000 rows into hub_chat_accounts (oldest out first).
    const baseMs = Date.now() - 30_000;
    const ins = hub.store.raw.query(
      "INSERT INTO hub_chat_accounts (user_id, provider_id, chat, account_id, used_at) VALUES (?, ?, ?, ?, ?)",
    );
    hub.store.raw.transaction(() => {
      for (let i = 0; i < 19_999; i++) {
        ins.run(alice.userId, prov.id, `pre_${String(i).padStart(5, "0")}`, accA.id, new Date(baseMs + i).toISOString());
      }
    })();
    for (let i = 0; i < 10; i++) {
      const key = extractChatKey(new Headers({ "x-helm-chat": `spam-${i}` }), null, alice.userId, prov.id)!;
      hub.store.setChatAccount(alice.userId, prov.id, key.chatHash, accA.id, new Date(baseMs + 25_000 + i));
    }
    const aliceRowCount = (
      hub.store.raw.query("SELECT COUNT(*) AS n FROM hub_chat_accounts WHERE user_id = ?").get(alice.userId) as { n: number }
    ).n;
    const oldestStillPresent = hub.store.raw
      .query("SELECT 1 FROM hub_chat_accounts WHERE user_id = ? AND chat = ?")
      .get(alice.userId, "pre_00000");

    expect(pickedForBob[0]).toBe("Bearer at_a");
    expect(aliceRowCount).toBeLessThanOrEqual(20_000);
    expect(oldestStillPresent).toBeNull();
  });

  test("R8-F4 [HIGH]: 5xx storm must cap upstream failover attempts per single request (not amplify 20 Antigravity accounts into 40+ vendor calls)", async () => {
    let upstreamInferenceCalls = 0;
    let totalUpstreamCalls = 0;
    const hub = makeHub({
      fetch: async (input) => {
        totalUpstreamCalls++;
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("generateContent")) upstreamInferenceCalls++;
        return new Response(JSON.stringify({ error: { message: "internal error" } }), {
          status: 500,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const alice = await createUser(hub, "alice@example.com");
    const prov = hub.store.createProvider({ slug: "antigravity", name: "Antigravity", type: "antigravity", enabled: true });

    for (let i = 0; i < 20; i++) {
      hub.store.createProviderAccount({
        providerId: prov.id,
        kind: "subscription",
        label: `AGY ${i}`,
        email: `agy${i}@example.com`,
        projectId: `proj-${i}`,
        accessToken: `at_agy_${i}`,
        refreshToken: `rt_agy_${i}`,
        expiresAt: "2028-01-01T00:00:00.000Z",
      });
    }

    const res = await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
      key: alice.key,
      body: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
    });
    expect(res.status).toBe(500);
    // A single client request must have a bounded retry/failover budget (e.g. <= 6 upstream calls),
    // NOT 40 inference calls (20 accounts x primary+fallback) + background poll storm.
    expect(upstreamInferenceCalls).toBeLessThanOrEqual(6);
    expect(totalUpstreamCalls).toBeLessThanOrEqual(10);
  });

  test("R8-F5a [MEDIUM]: Final HTTP 429 when nowAccess.state !== 'busy' must not double-record hub_usage_logs", async () => {
    const hub = makeHub({
      fetch: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (!url.includes("/v1/messages")) {
          return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
        }
        // Sleep 60ms so acc1's 25ms cooldown expires while acc2 is in flight -> nowAccess.state === "ready"
        await Bun.sleep(60);
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        });
      },
    });
    const user = await createUser(hub, "double@example.com");
    const prov = hub.store.createProvider({ slug: "claude", name: "Claude", type: "claude", enabled: true });
    const acc1 = hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "Claude 1 (almost un-rested)",
      accessToken: "at_c1",
      refreshToken: "rt_c1",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    hub.store.markProviderAccountError(acc1.id, "HTTP 429", new Date(Date.now() + 25).toISOString());
    hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "Claude 2 (active candidate)",
      accessToken: "at_c2",
      refreshToken: "rt_c2",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });

    const res = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.status).toBe(429);
    const countRow = hub.store.raw.query("SELECT COUNT(*) AS n FROM hub_usage_logs WHERE user_id = ?").get(user.userId) as { n: number };
    expect(countRow.n).toBe(1);
  });

  test("R8-F5b [MEDIUM]: Antigravity project discovery failure must not leak raw upstream/GCP error details to a non-admin member", async () => {
    const leakedSecretDetail = "projects/corp-internal-billing-99421: IAM denied for svc-exec@corp.iam.gserviceaccount.com";
    const hub = makeHub({
      fetch: async () =>
        new Response(leakedSecretDetail, {
          status: 403,
          headers: { "content-type": "text/plain" },
        }),
    });
    const alice = await createUser(hub, "alice@example.com");
    const prov = hub.store.createProvider({ slug: "antigravity", name: "Antigravity", type: "antigravity", enabled: true });
    hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "AGY No Project",
      email: "owner-corp@example.com",
      projectId: null,
      accessToken: "at_agy_noproj",
      refreshToken: "rt_agy_noproj",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });

    const res = await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
      key: alice.key,
      body: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
    });
    expect(res.status).toBe(503);
    expect(res.text).not.toContain("corp-internal-billing-99421");
    expect(res.text).not.toContain("svc-exec@corp.iam.gserviceaccount.com");
  });

  test("R8-F5c [MEDIUM]: buildCodexForwardRequest must strip caller-supplied chatgpt-account-id and chatgpt-* headers", () => {
    const plan = buildCodexForwardRequest({
      path: "/v1/responses",
      method: "POST",
      incomingHeaders: {
        "content-type": "application/json",
        "chatgpt-account-id": "spoofed-org-uuid",
        "chatgpt-session-token": "leaked-cookie-val",
      },
      bodyBytes: new TextEncoder().encode(JSON.stringify({ model: "gpt-5.3-codex", input: "hi" })),
      accessToken: "at_codex_real",
      accountId: undefined,
    });
    expect(plan.headers.get("chatgpt-account-id")).toBeNull();
    expect(plan.headers.get("chatgpt-session-token")).toBeNull();
  });
});

describe("Round 8 Hub security review — soundness checks", () => {
  test("P-Sound 1: accountAccess='subscription' never fails over to an api_key account (on /p/claude or old slug) and budgets hold", async () => {
    const usedTokens: string[] = [];
    const hub = makeHub({
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        const auth = req.headers.get("authorization") ?? req.headers.get("x-api-key") ?? "";
        usedTokens.push(auth);
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "120" },
        });
      },
    });
    const subOnly = await createUser(hub, "subonly@example.com", { accountAccess: "subscription" });
    const prov = hub.store.createProvider({ slug: "claude", name: "Claude", type: "claude", enabled: true });
    hub.store.raw.query("INSERT INTO hub_provider_addresses (slug, provider_id) VALUES (?, ?)").run("claude-legacy", prov.id);
    hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "Sub 1",
      accessToken: "at_sub_1",
      refreshToken: "rt_sub_1",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "api_key",
      label: "Paid API Key",
      accessToken: "sk-ant-paid-key-must-not-be-used",
    });

    const r1 = await call(hub, "POST", "/p/claude/v1/messages", {
      key: subOnly.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });
    expect(r1.status).toBe(429);

    const r2 = await call(hub, "POST", "/p/claude-legacy/v1/messages", {
      key: subOnly.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });
    expect(r2.status).toBe(429);
    expect(usedTokens.some((t) => t.includes("sk-ant-paid-key-must-not-be-used"))).toBe(false);

    // Budget enforcement holds on legacy address too.
    hub.store.updateUser(subOnly.userId, { limit5hUsd: 0.0001 });
    hub.store.logUsage({
      userId: subOnly.userId,
      kind: "llm",
      provider: "claude",
      model: "claude-sonnet-4-6",
      inputTokens: 1000,
      outputTokens: 1000,
      audioSeconds: 0,
      estimatedCostUsd: 1.0,
      statusCode: 200,
    });
    const beforeBudgetCalls = usedTokens.length;
    const r3 = await call(hub, "POST", "/p/claude-legacy/v1/messages", {
      key: subOnly.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });
    expect(r3.status).toBe(429);
    expect(usedTokens.length).toBe(beforeBudgetCalls);
    expect(r3.text).toMatch(/budget|limit|spending/i);
  });

  test("P-Sound 2: per-user chat key isolation, x-helm-chat stripped upstream, secrets omitted from summaries, no double-charge on 5xx failover", async () => {
    const upstreamHeadersSeen: Array<Record<string, string>> = [];
    let attempt = 0;
    const hub = makeHub({
      fetch: async (input, init) => {
        const req = input instanceof Request ? input : new Request(input, init);
        if (!req.url.includes("/v1/messages")) {
          return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
        }
        const h: Record<string, string> = {};
        req.headers.forEach((v, k) => {
          h[k] = v;
        });
        upstreamHeadersSeen.push(h);
        attempt++;
        if (attempt === 1) {
          return new Response("upstream 502", { status: 502 });
        }
        return new Response(
          JSON.stringify({ id: "msg_ok", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 10, output_tokens: 5 } }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const alice = await createUser(hub, "alice@example.com");
    const bob = await createUser(hub, "bob@example.com");
    const prov = hub.store.createProvider({ slug: "claude", name: "Claude", type: "claude", enabled: true });
    const a1 = hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "C1",
      accessToken: "at_secret_1",
      refreshToken: "rt_secret_1",
      metadata: { oauthClientSecret: "super-secret-client" },
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "C2",
      accessToken: "at_secret_2",
      refreshToken: "rt_secret_2",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });

    // Identical x-helm-chat for two users yields distinct SHA-256 keys; raw chat ID is never persisted.
    const kAlice = extractChatKey(new Headers({ "x-helm-chat": "thr_shared_guess" }), null, alice.userId, prov.id)!.chatHash;
    const kBob = extractChatKey(new Headers({ "x-helm-chat": "thr_shared_guess" }), null, bob.userId, prov.id)!.chatHash;
    expect(kAlice).not.toBe(kBob);
    expect(kAlice).not.toContain("thr_shared_guess");
    expect(kAlice).toMatch(/^[a-f0-9]{64}$/);

    // 5xx failover succeeds on second account, logs usage ONCE, and strips x-helm-chat upstream.
    const res = await call(hub, "POST", "/p/claude/v1/messages", {
      key: alice.key,
      headers: { "x-helm-chat": "thr_private_chat_123" },
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.status).toBe(200);
    expect(upstreamHeadersSeen.length).toBe(2);
    for (const h of upstreamHeadersSeen) {
      expect(h["x-helm-chat"]).toBeUndefined();
    }
    const countRow = hub.store.raw.query("SELECT COUNT(*) AS n FROM hub_usage_logs WHERE user_id = ?").get(alice.userId) as { n: number };
    expect(countRow.n).toBe(1);

    // sanitizeProviderAccount and /api/providers omit tokens and oauthClientSecret.
    const summary = sanitizeProviderAccount(a1);
    const serialized = JSON.stringify(summary);
    expect(serialized).not.toContain("at_secret_1");
    expect(serialized).not.toContain("rt_secret_1");
    expect(serialized).not.toContain("super-secret-client");

    const listRes = await call(hub, "GET", "/api/providers", { key: alice.key });
    expect(listRes.status).toBe(200);
    expect(listRes.text).not.toContain("at_secret_1");
    expect(listRes.text).not.toContain("super-secret-client");
  });

  test("P-Sound 3: Migration 23 resilience (empty Hub, 50 accounts, broken JSON, slug collision, disabled stays disabled)", () => {
    // 1. Empty Hub
    const emptyDir = makeTempDir("helm-r8-m23-empty-");
    const emptyPath = join(emptyDir, "hub.db");
    buildDbAtVersion22(emptyPath).close();
    const emptyStore = new HubStore(emptyPath);
    expect(emptyStore.listProviders()).toEqual([]);
    emptyStore.close();

    // 2. 50 accounts + broken JSON + openai_compatible slug collision + disabled connection
    const oddDir = makeTempDir("helm-r8-m23-odd-");
    const oddPath = join(oddDir, "hub.db");
    const raw = buildDbAtVersion22(oddPath);
    raw.exec(`
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_compat_collide', 'claude', 'Custom Proxy Named Claude', 'openai_compatible', 1, '{bad-json', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_cl_1', 'claude-team', 'Claude Team', 'claude', 1, '{not-json', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
        ('prv_cl_off', 'claude-off', 'Claude Off', 'claude', 0, '{}', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
    `);
    for (let i = 0; i < 49; i++) {
      insertV22Account(raw, {
        id: `acc_cl_${i}`,
        providerId: "prv_cl_1",
        email: `u${i}@example.com`,
        accountId: `acct_${i}`,
        metadataJson: "{broken",
        quotaJson: "{broken",
      });
    }
    insertV22Account(raw, {
      id: "acc_cl_off",
      providerId: "prv_cl_off",
      email: "off@example.com",
      accountId: "acct_off",
      disabled: 0,
    });
    raw.close();

    const store = new HubStore(oddPath);
    const claudePool = store.getProviderBySlug("claude");
    expect(claudePool?.type).toBe("claude");
    const accounts = store.listProviderAccounts(claudePool!.id);
    expect(accounts.length).toBe(50);
    expect(accounts.find((a) => a.id === "acc_cl_off")?.disabled).toBe(true);
    const custom = store.getProvider("prv_compat_collide");
    expect(custom?.slug).toBe("claude-custom");
    store.close();
  });

  test("P-Sound 4: Hub dashboard CSP and renderProvidersHtml escape hostile HTML in labels, emails, and vendor error texts", async () => {
    const hub = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-security-policy") ?? "").toContain("default-src 'none'");

    const html = renderDashboardHtml();
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    const exposed = script.replace(
      /\}\)\(\);\s*$/,
      "globalThis.__dash = { renderProvidersHtml: renderProvidersHtml, renderAccountRow: renderAccountRow, esc: esc }; })();",
    );
    const noopEl = () => ({
      addEventListener() {},
      classList: { add() {}, remove() {}, toggle() {} },
      setAttribute() {},
      querySelector: () => null,
      querySelectorAll: () => [],
      style: {},
      innerHTML: "",
      textContent: "",
      value: "",
    });
    const ctx = vm.createContext({
      window: { location: { origin: "https://hub.test", hash: "", pathname: "/dashboard", href: "https://hub.test/dashboard" }, addEventListener() {} },
      document: {
        getElementById: () => noopEl(),
        querySelector: () => noopEl(),
        querySelectorAll: () => [],
        addEventListener() {},
        body: noopEl(),
      },
      location: { origin: "https://hub.test", hash: "", pathname: "/dashboard", href: "https://hub.test/dashboard" },
      localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" }),
      setTimeout,
      clearTimeout,
      setInterval: () => 0,
      clearInterval() {},
      URL,
      URLSearchParams,
      Date,
      Math,
      JSON,
      Object,
      Array,
      String,
      Number,
      Boolean,
      RegExp,
      Promise,
      console,
    });
    vm.runInContext(exposed, ctx);
    const xss = `"><img src=x onerror=alert(1)>`;
    const rendered = (ctx as any).__dash.renderProvidersHtml([
      {
        id: "prv_1",
        slug: "claude",
        name: `Claude ${xss}`,
        type: "claude",
        enabled: true,
        config: {},
        accounts: [
          {
            id: "acc_1",
            kind: "subscription",
            label: `Label ${xss}`,
            email: `evil${xss}@example.com`,
            disabled: false,
            lastError: `Vendor err ${xss}`,
            quota: { fetchedAt: new Date().toISOString(), source: "poll", windows: [], error: `Quota err ${xss}` },
            limits: [],
            activeChats: 0,
          },
        ],
      },
    ]) as string;
    expect(rendered).not.toContain("<img src=x onerror=alert(1)>");
    expect(rendered).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });
});
