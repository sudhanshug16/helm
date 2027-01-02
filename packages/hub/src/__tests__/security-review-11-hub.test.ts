import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { issueApiKey } from "../auth";
import { HUB_MIGRATIONS } from "../db";
import { createHubServer, type HubServer } from "../server";

/**
 * Security & Resilience Review — Round 11 (Hub Account Pools post-R8 fixes)
 *
 * Tests prefixed with `R11-F*` assert the required security/correctness property and
 * FAIL on the current branch, proving each finding reproducibly.
 * Tests prefixed with `R11-Sound*` verify races, restarts, legacy `/p/<old-slug>` routing,
 * and R8 fixes that held up under attack.
 */

const servers: HubServer[] = [];
const dirs: string[] = [];

function makeDir(prefix = "helm-r11-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeHub(opts: {
  dataDir?: string;
  dbPath?: string;
  fetch?: (req: Request) => Promise<Response>;
  upstreamKeys?: Record<string, string>;
  finishAnswersMs?: number;
} = {}): HubServer {
  const dataDir = opts.dataDir ?? makeDir();
  const srv = createHubServer({
    dataDir,
    dbPath: opts.dbPath ?? join(dataDir, "hub.db"),
    publicUrl: "https://hub.example.test",
    adminKey: "r11-admin-secret",
    upstreamKeys: opts.upstreamKeys,
    finishAnswersMs: opts.finishAnswersMs ?? 200,
    fetch: opts.fetch ?? (async () => new Response("unexpected fetch", { status: 500 })),
    log: () => {},
  });
  servers.push(srv);
  return srv;
}

function makeUser(
  hub: HubServer,
  email: string,
  opts: {
    name?: string;
    role?: "member" | "person" | "editor" | "admin";
    allowedProviders?: string[];
    accountAccess?: "any" | "subscription" | "api_key";
    limit5hUsd?: number | null;
  } = {},
) {
  const user = hub.store.createUser({
    email,
    name: opts.name ?? email.split("@")[0]!,
    role: opts.role ?? "person",
    allowedProviders: opts.allowedProviders ?? [],
    accountAccess: opts.accountAccess ?? "any",
    monthlyTokenLimit: null,
    limit5hUsd: opts.limit5hUsd ?? null,
  });
  const key = issueApiKey(hub.store, user.id, "laptop");
  return { user, key: key.key };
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

function okClaudeJson(text = "ok", inputTokens = 10, outputTokens = 5): Response {
  return Response.json({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-6",
    content: [{ type: "text", text }],
    usage: { input_tokens: inputTokens, output_tokens: outputTokens },
  });
}

function okGeminiJson(text = "ok", promptTokens = 10, outTokens = 5): Response {
  return Response.json({
    response: {
      candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: promptTokens, candidatesTokenCount: outTokens },
    },
  });
}

function okCodexSse(text = "ok", inputTokens = 10, outputTokens = 5): Response {
  const body = `event: response.completed\ndata: ${JSON.stringify({
    type: "response.completed",
    response: {
      id: "resp_1",
      status: "completed",
      model: "gpt-5.3-codex",
      output: [{ type: "message", id: "m1", role: "assistant", content: [{ type: "output_text", text }] }],
      usage: { input_tokens: inputTokens, output_tokens: outputTokens },
    },
  })}\n\n`;
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await s.close().catch(() => {});
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// ===========================================================================
// FAILING PROOFS — R11-F1 .. R11-F10 (excluding R11-F6 which is in daemon)
// ===========================================================================

describe("Round 11 Security & Resilience Attack — Hub Proofs", () => {
  test("R11-F1 [HIGH]: Ordinary members must NOT see company pool account IDs, labels, or OAuth emails via /api/usage/analytics or /api/usage/logs", async () => {
    const hub = makeHub({ fetch: async () => okClaudeJson("hello") });
    const { provider } = hub.store.ensurePooledProvider("claude");
    const acc = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Executive Private Max",
      email: "exec-private@corp.example.test",
      accountId: "org_exec_99",
      accessToken: "at_exec",
      refreshToken: "rt_exec",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const ana = makeUser(hub, "ana@example.com", { role: "person" });

    // Ana makes one normal chat request.
    const r = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": ana.key,
          "content-type": "application/json",
          "x-helm-chat": "thr_ana_1",
        },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(r.status).toBe(200);

    // Ana queries her own usage analytics and logs with her ordinary member key.
    const analyticsRes = await hub.fetch(
      new Request("https://hub.example.test/api/usage/analytics", {
        headers: { authorization: `Bearer ${ana.key}` },
      }),
    );
    expect(analyticsRes.status).toBe(200);
    const analyticsText = await analyticsRes.text();

    const logsRes = await hub.fetch(
      new Request("https://hub.example.test/api/usage/logs", {
        headers: { authorization: `Bearer ${ana.key}` },
      }),
    );
    expect(logsRes.status).toBe(200);
    const logsText = await logsRes.text();

    // Ordinary members must NEVER receive pool account IDs, admin labels, or private OAuth emails.
    expect(analyticsText).not.toContain(acc.id);
    expect(analyticsText).not.toContain("Executive Private Max");
    expect(analyticsText).not.toContain("exec-private@corp.example.test");
    expect(logsText).not.toContain(acc.id);
  });

  test("R11-F2a [HIGH]: Final 403 / non-busy 429 / 5xx must NOT return the company's raw vendor org/project error text to an ordinary member", async () => {
    const hub = makeHub({
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              type: "permission_error",
              message: "Organization 'Acme Exec Billing' (org_secret_771) suspended for billing issue on project corp-prod-99421",
            },
          }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Corp 1",
      email: "c1@example.com",
      accessToken: "at_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const ana = makeUser(hub, "ana@example.com", { role: "person" });

    const res = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    const text = await res.text();

    expect(text).not.toContain("Acme Exec Billing");
    expect(text).not.toContain("org_secret_771");
    expect(text).not.toContain("corp-prod-99421");
  });

  test("R11-F2b [HIGH]: Cap-exhausted 429 (4+ accounts where first 3 return 429) must NOT leak raw vendor 429 error text to an ordinary member", async () => {
    const hub = makeHub({
      fetch: async () =>
        new Response(
          JSON.stringify({
            error: {
              type: "rate_limit_error",
              message: "Organization corp-secret-tier-88412 exceeded quota",
            },
          }),
          { status: 429, headers: { "content-type": "application/json", "retry-after": "120" } },
        ),
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    for (let i = 1; i <= 4; i++) {
      hub.store.createProviderAccount({
        providerId: provider.id,
        kind: "subscription",
        label: `Acct ${i}`,
        email: `a${i}@example.com`,
        accessToken: `at_${i}`,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }
    const ana = makeUser(hub, "ana@example.com", { role: "person" });

    const res = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    const text = await res.text();

    // 4th account is still ready so `nowAccess.state !== "busy"`, yet the raw 429 body must NOT leak.
    expect(text).not.toContain("corp-secret-tier-88412");
  });

  test("R11-F3 [HIGH]: Crafted Claude HTTP 400 echoing 'credit balance is too low' must NOT rest shared accounts or retry across accounts", async () => {
    let calls = 0;
    const hub = makeHub({
      fetch: async (req) => {
        calls++;
        const raw = await req.text();
        // Real Anthropic 400 validation error echoing an unknown input field name from the caller's request.
        if (raw.includes("credit balance is too low")) {
          return Response.json(
            {
              type: "error",
              error: {
                type: "invalid_request_error",
                message: "credit balance is too low: Extra inputs are not permitted",
              },
            },
            { status: 400 },
          );
        }
        return okClaudeJson("healthy");
      },
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    const a1 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Sub 1",
      email: "s1@example.com",
      accessToken: "at_s1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const a2 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Sub 2",
      email: "s2@example.com",
      accessToken: "at_s2",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const a3 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Sub 3",
      email: "s3@example.com",
      accessToken: "at_s3",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const ana = makeUser(hub, "ana@example.com");
    const ben = makeUser(hub, "ben@example.com");

    // Ana sends ONE crafted 400 request with an unknown field echoing the phrase.
    const attack = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 16,
          "credit balance is too low": true,
          messages: [{ role: "user", content: "hi" }],
        }),
      }),
    );
    expect(attack.status).toBe(400);

    // Rule: a 400 from the request itself must NEVER retry elsewhere or rest any shared account.
    expect(calls).toBe(1);
    expect(hub.store.getProviderAccount(a1.id)?.cooldownUntil).toBeNull();
    expect(hub.store.getProviderAccount(a2.id)?.cooldownUntil).toBeNull();
    expect(hub.store.getProviderAccount(a3.id)?.cooldownUntil).toBeNull();

    // Ben's legitimate request right after MUST succeed (not get 429 busy!).
    const benRes = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ben.key, "content-type": "application/json" },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 16,
          messages: [{ role: "user", content: "legitimate work" }],
        }),
      }),
    );
    expect(benRes.status).toBe(200);
  });

  test("R11-F4 [HIGH]: Migration 23 must NOT grant a user with allowed_providers=['p:claude'] (pointing at an openai_compatible server) access to the pooled Claude subscription", async () => {
    const dir = makeDir("helm-r11-m23-");
    const dbPath = join(dir, "hub.db");
    const raw = buildDbAtVersion22(dbPath);

    // Before Migration 23:
    // - `claude` (type: openai_compatible) is a cheap local server.
    // - `claude-corp` (type: claude) is the company's private Claude subscription.
    // - Ana has allowed_providers_json = '["p:claude"]'.
    //   In isProviderAllowedForUser, `p:<slug>` matches ONLY provider.slug (NOT provider.type),
    //   so before migration Ana had access ONLY to the openai_compatible server and 403 on `claude-corp`.
    raw.exec(`
      INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, created_at, updated_at)
      VALUES ('usr_ana', 'ana@example.com', 'Ana', 'person', 'wt_ana', '["p:claude"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_local', 'claude', 'Local vLLM', 'openai_compatible', 1, '{"baseUrl":"https://local.example.test/v1","apiKey":"sk-local"}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_corp', 'claude-corp', 'Corp Claude', 'claude', 1, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
      INSERT INTO hub_provider_accounts (
        id, provider_id, kind, label, email, account_id, access_token, expires_at, metadata_json, disabled, created_at, updated_at
      ) VALUES (
        'acc_corp', 'prv_corp', 'subscription', 'Corp Max', 'corp@example.com', 'org_corp', 'at_corp',
        '2029-01-01T00:00:00.000Z', '{}', 0, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'
      );
    `);
    raw.close();

    // Open HubServer (triggers Migration 23).
    const hub = makeHub({ dataDir: dir, dbPath, fetch: async () => okClaudeJson("leaked corp claude") });
    const anaKey = issueApiKey(hub.store, "usr_ana", "laptop").key;

    // Ana tries to access the newly pooled company Claude subscription at /p/claude!
    const res = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": anaKey, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(res.status).toBe(403);
  });

  test("R11-F5 [HIGH]: One client request must NOT cause more than 6 total vendor calls (including background quota/rest polls)", async () => {
    let totalVendorCalls = 0;
    const touchedTokens = new Set<string>();
    const hub = makeHub({
      fetch: async (req) => {
        totalVendorCalls++;
        const auth = req.headers.get("authorization");
        if (auth) touchedTokens.add(auth);
        return new Response("upstream outage", { status: 500 });
      },
    });
    const { provider } = hub.store.ensurePooledProvider("antigravity");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const staleIso = new Date(Date.now() - 2 * 3_600_000).toISOString();

    // 4 ready accounts with stale/missing quota + 2 long-resting accounts eligible for background recheck.
    for (let i = 1; i <= 4; i++) {
      hub.store.createProviderAccount({
        providerId: provider.id,
        kind: "subscription",
        label: `Ready ${i}`,
        email: `r${i}@example.com`,
        projectId: `proj-r${i}`,
        accessToken: `at_ready_${i}`,
        expiresAt: futureIso,
      });
    }
    for (let i = 1; i <= 2; i++) {
      const restAcc = hub.store.createProviderAccount({
        providerId: provider.id,
        kind: "subscription",
        label: `Rest ${i}`,
        email: `rest${i}@example.com`,
        projectId: `proj-rest${i}`,
        accessToken: `at_rest_${i}`,
        expiresAt: futureIso,
      });
      hub.store.updateProviderAccountQuota(restAcc.id, { windows: [{ name: "gemini-2.5-pro", remainingPercent: 0 }], fetchedAt: staleIso, source: "poll" }, staleIso);
      hub.store.markProviderAccountError(restAcc.id, "HTTP 429 rate limited", new Date(Date.now() + 3_600_000).toISOString());
    }

    const ana = makeUser(hub, "ana@example.com");
    await hub.fetch(
      new Request("https://hub.example.test/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
        method: "POST",
        headers: { "x-goog-api-key": ana.key, "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      }),
    );

    // Let background quota/rest polls triggered by that single request finish.
    await Bun.sleep(50);

    expect({ accountsTouched: touchedTokens.size, totalVendorCalls }).toEqual({
      accountsTouched: expect.any(Number),
      totalVendorCalls: expect.any(Number),
    });
    expect(totalVendorCalls).toBeLessThanOrEqual(6);
    expect(touchedTokens.size).toBeLessThanOrEqual(3);
  });

  test("R11-F7 [MEDIUM]: Zero-cost /v1/messages/count_tokens flood by one user must NOT skew account balancing for another user", async () => {
    const authsForBen: string[] = [];
    const hub = makeHub({
      fetch: async (req) => {
        if (req.url.includes("/count_tokens")) {
          return Response.json({ input_tokens: 1 });
        }
        authsForBen.push(req.headers.get("authorization") ?? "");
        return okClaudeJson("for ben");
      },
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();

    const a = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Account A (emptier)",
      email: "a@example.com",
      accessToken: "at_a",
      expiresAt: futureIso,
    });
    hub.store.updateProviderAccountQuota(
      a.id,
      { windows: [{ name: "5h", usedPercent: 5, remainingPercent: 95, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );

    const b = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Account B (busier)",
      email: "b@example.com",
      accessToken: "at_b",
      expiresAt: futureIso,
    });
    hub.store.updateProviderAccountQuota(
      b.id,
      { windows: [{ name: "5h", usedPercent: 30, remainingPercent: 70, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );

    const ana = makeUser(hub, "ana@example.com");
    const ben = makeUser(hub, "ben@example.com");

    // Ana sends 9 free count_tokens calls with fresh x-helm-chat values ($0, 0 tokens billed).
    // 9 * -3 = -27 penalty drops Account A from 95 -> 68 (< Account B's 70).
    for (let i = 0; i < 9; i++) {
      const r = await hub.fetch(
        new Request("https://hub.example.test/p/claude/v1/messages/count_tokens", {
          method: "POST",
          headers: {
            "x-api-key": ana.key,
            "content-type": "application/json",
            "x-helm-chat": `ana-skew-${i}`,
          },
          body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      expect(r.status).toBe(200);
    }

    // Ben sends a real new chat: Account A still has 95% room vs B's 70%, so Ben MUST land on Account A.
    const benRes = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: {
          "x-api-key": ben.key,
          "content-type": "application/json",
          "x-helm-chat": "ben-real-chat",
        },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hello" }] }),
      }),
    );
    expect(benRes.status).toBe(200);
    expect(authsForBen[0]).toBe("Bearer at_a");
  });

  test("R11-F8 [MEDIUM]: Deleting an account while its Antigravity request is in flight and returns group 429 must fail over cleanly (not crash HTTP 500 with FK error)", async () => {
    let acc1Id = "";
    let hubRef!: HubServer;
    const hub = makeHub({
      fetch: async (req) => {
        if (req.headers.get("authorization") === "Bearer at_1") {
          // Simulate admin removing Account 1 while upstream is still answering with 429.
          hubRef.store.deleteProviderAccount(acc1Id);
          return Response.json(
            { error: { code: 429, message: "quota exceeded", details: [{ retryDelay: "60s" }] } },
            { status: 429 },
          );
        }
        return okGeminiJson("answered by account 2");
      },
    });
    hubRef = hub;
    const { provider } = hub.store.ensurePooledProvider("antigravity");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const nowIso = new Date().toISOString();

    const a1 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A1",
      email: "a1@example.com",
      projectId: "proj-1",
      accessToken: "at_1",
      expiresAt: futureIso,
    });
    acc1Id = a1.id;
    hub.store.updateProviderAccountQuota(
      a1.id,
      { windows: [{ name: "gemini-2.5-pro", remainingPercent: 95, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );

    const a2 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A2",
      email: "a2@example.com",
      projectId: "proj-2",
      accessToken: "at_2",
      expiresAt: futureIso,
    });
    hub.store.updateProviderAccountQuota(
      a2.id,
      { windows: [{ name: "gemini-2.5-pro", remainingPercent: 50, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );

    const ana = makeUser(hub, "ana@example.com");
    const res = await hub.fetch(
      new Request("https://hub.example.test/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
        method: "POST",
        headers: { "x-goog-api-key": ana.key, "content-type": "application/json", "x-helm-chat": "thr_race_del" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      }),
    );

    // Must fail over cleanly to Account 2 (HTTP 200), NOT crash with HTTP 500 internal error.
    expect(res.status).toBe(200);
  });

  test("R11-F9 [MEDIUM]: Usage must still be logged when failover's last candidate is disabled/deleted mid-request", async () => {
    let acc2Id = "";
    let hubRef!: HubServer;
    const hub = makeHub({
      fetch: async () => {
        // While Account 1 fails with 429, admin disables Account 2 before failover tries it.
        hubRef.store.updateProviderAccount(acc2Id, { disabled: true });
        return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "60" },
        });
      },
    });
    hubRef = hub;
    const { provider } = hub.store.ensurePooledProvider("claude");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const nowIso = new Date().toISOString();

    const a1 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A1",
      email: "a1@example.com",
      accessToken: "at_1",
      expiresAt: futureIso,
    });
    hub.store.updateProviderAccountQuota(
      a1.id,
      { windows: [{ name: "5h", usedPercent: 10, remainingPercent: 90, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );
    const a2 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A2",
      email: "a2@example.com",
      accessToken: "at_2",
      expiresAt: futureIso,
    });
    acc2Id = a2.id;
    hub.store.updateProviderAccountQuota(
      a2.id,
      { windows: [{ name: "5h", usedPercent: 40, remainingPercent: 60, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );

    const ana = makeUser(hub, "ana@example.com");
    const res = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(res.status).toBe(429);

    const count = (hub.store.raw.query("SELECT COUNT(*) AS n FROM hub_usage_logs WHERE user_id = ?").get(ana.user.id) as { n: number }).n;
    expect(count).toBe(1);
  });

  test("R11-F10 [LOW-MEDIUM]: Auxiliary flash-lite call sharing x-helm-chat must NOT evict the main gemini-4-neon chat from its warm-cached account when only flash rests", async () => {
    const authsForMain: string[] = [];
    const hub = makeHub({
      fetch: async (req) => {
        const body = (await req.json()) as { model?: string };
        const auth = req.headers.get("authorization") ?? "";
        if (body.model === "gemini-3.1-flash-lite" && auth === "Bearer at_a") {
          return Response.json(
            { error: { code: 429, message: "flash limit", details: [{ retryDelay: "300s" }] } },
            { status: 429 },
          );
        }
        if (body.model === "gemini-4-neon") authsForMain.push(auth);
        return okGeminiJson("ok");
      },
    });
    const { provider } = hub.store.ensurePooledProvider("antigravity");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const nowIso = new Date().toISOString();

    const a = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A",
      email: "a@example.com",
      projectId: "proj-a",
      accessToken: "at_a",
      expiresAt: futureIso,
    });
    hub.store.updateProviderAccountQuota(
      a.id,
      {
        windows: [
          { name: "gemini-4-neon", remainingPercent: 90, resetAt: futureIso },
          { name: "gemini-3.1-flash-lite", remainingPercent: 90, resetAt: futureIso },
        ],
        fetchedAt: nowIso,
        source: "poll",
      },
      nowIso,
    );
    const b = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "B",
      email: "b@example.com",
      projectId: "proj-b",
      accessToken: "at_b",
      expiresAt: futureIso,
    });
    hub.store.updateProviderAccountQuota(
      b.id,
      {
        windows: [
          { name: "gemini-4-neon", remainingPercent: 40, resetAt: futureIso },
          { name: "gemini-3.1-flash-lite", remainingPercent: 80, resetAt: futureIso },
        ],
        fetchedAt: nowIso,
        source: "poll",
      },
      nowIso,
    );

    const ana = makeUser(hub, "ana@example.com");

    // Turn 1: Main chat on gemini-4-neon lands on Account A (warm prompt cache on A).
    const t1 = await hub.fetch(
      new Request("https://hub.example.test/p/antigravity/v1beta/models/gemini-4-neon:generateContent", {
        method: "POST",
        headers: { "x-goog-api-key": ana.key, "content-type": "application/json", "x-helm-chat": "thr_agy_1" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "turn 1" }] }] }),
      }),
    );
    expect(t1.status).toBe(200);
    expect(authsForMain[0]).toBe("Bearer at_a");

    // Auxiliary title/summary request on gemini-3.1-flash-lite with the same x-helm-chat hits flash 429 on A -> fails over to B.
    const aux = await hub.fetch(
      new Request("https://hub.example.test/p/antigravity/v1beta/models/gemini-3.1-flash-lite:generateContent", {
        method: "POST",
        headers: { "x-goog-api-key": ana.key, "content-type": "application/json", "x-helm-chat": "thr_agy_1" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "title" }] }] }),
      }),
    );
    expect(aux.status).toBe(200);

    // Turn 2: Main chat on gemini-4-neon MUST stay on Account A (its gemini group is healthy and warm-cached!).
    const t2 = await hub.fetch(
      new Request("https://hub.example.test/p/antigravity/v1beta/models/gemini-4-neon:generateContent", {
        method: "POST",
        headers: { "x-goog-api-key": ana.key, "content-type": "application/json", "x-helm-chat": "thr_agy_1" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "turn 1" }] }, { role: "user", parts: [{ text: "turn 2" }] }] }),
      }),
    );
    expect(t2.status).toBe(200);
    expect(authsForMain[1]).toBe("Bearer at_a");
  });
});

// ===========================================================================
// SOUNDNESS, RACES, RESTARTS & LEGACY ADDRESS CHECKS
// ===========================================================================

describe("Round 11 Soundness — Races, Restarts, Legacy /p/<old-slug>, Headers, Isolation", () => {
  test("R11-Sound 1 (Races): Concurrent requests in one chat land on 1 account, concurrent new chats spread across accounts, and singleflight refresh runs once", async () => {
    let refreshCalls = 0;
    const seenByChat = new Map<string, string[]>();
    const hub = makeHub({
      fetch: async (req) => {
        if (req.url.includes("/oauth/token")) {
          refreshCalls++;
          await Bun.sleep(20);
          return Response.json({
            access_token: "at_refreshed_1",
            refresh_token: "rt_refreshed_1",
            expires_in: 3600,
          });
        }
        await Bun.sleep(25);
        const body = (await req.json()) as { messages?: Array<{ content: string }> };
        const tag = body.messages?.[0]?.content ?? "";
        const auth = req.headers.get("authorization") ?? "";
        seenByChat.set(tag, [...(seenByChat.get(tag) ?? []), auth]);
        return okClaudeJson("ok");
      },
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    const nowIso = new Date().toISOString();
    const soonIso = new Date(Date.now() + 10_000).toISOString(); // expiring soon -> triggers singleflight refresh
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();

    const a1 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A1",
      email: "a1@example.com",
      accessToken: "at_stale_1",
      refreshToken: "rt_1",
      expiresAt: soonIso,
    });
    hub.store.updateProviderAccountQuota(
      a1.id,
      { windows: [{ name: "5h", usedPercent: 20, remainingPercent: 80, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );
    const a2 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A2",
      email: "a2@example.com",
      accessToken: "at_2",
      refreshToken: "rt_2",
      expiresAt: futureIso,
    });
    hub.store.updateProviderAccountQuota(
      a2.id,
      { windows: [{ name: "5h", usedPercent: 20, remainingPercent: 80, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );
    const a3 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A3",
      email: "a3@example.com",
      accessToken: "at_3",
      refreshToken: "rt_3",
      expiresAt: futureIso,
    });
    hub.store.updateProviderAccountQuota(
      a3.id,
      { windows: [{ name: "5h", usedPercent: 20, remainingPercent: 80, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );

    const ana = makeUser(hub, "ana@example.com");

    // 6 concurrent requests in ONE brand-new chat: must all reserve the SAME account & refresh once.
    const sameChat = await Promise.all(
      Array.from({ length: 6 }, () =>
        hub.fetch(
          new Request("https://hub.example.test/p/claude/v1/messages", {
            method: "POST",
            headers: { "x-api-key": ana.key, "content-type": "application/json", "x-helm-chat": "same-chat-race" },
            body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "same-chat" }] }),
          }),
        ),
      ),
    );
    expect(sameChat.every((r) => r.status === 200)).toBe(true);
    expect(new Set(seenByChat.get("same-chat")).size).toBe(1);
    expect(refreshCalls).toBeLessThanOrEqual(1);

    // 9 concurrent requests in 9 DISTINCT new chats: must spread across all 3 accounts via inUse.
    const manyChats = await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        hub.fetch(
          new Request("https://hub.example.test/p/claude/v1/messages", {
            method: "POST",
            headers: { "x-api-key": ana.key, "content-type": "application/json", "x-helm-chat": `burst-${i}` },
            body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "burst" }] }),
          }),
        ),
      ),
    );
    expect(manyChats.every((r) => r.status === 200)).toBe(true);
    expect(new Set(seenByChat.get("burst")).size).toBe(3);
  });

  test("R11-Sound 2 (Mid-stream delete & sign-in expiry + All resting + Hub restart): chat survives restart and mid-stream changes stay clean", async () => {
    const dir = makeDir("helm-r11-restart-");
    const dbPath = join(dir, "hub.db");

    // 1. Mid-stream account deletion + sign-in expiry on next turn.
    let releaseStream!: () => void;
    const streamGate = new Promise<void>((r) => (releaseStream = r));
    const seenAuths: string[] = [];

    const hub1 = makeHub({
      dataDir: dir,
      dbPath,
      fetch: async (req) => {
        if (req.url.includes("/oauth/token")) {
          return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
        }
        const auth = req.headers.get("authorization") ?? "";
        seenAuths.push(auth);
        const body = (await req.json()) as { stream?: boolean; messages?: Array<{ content: string }> };
        if (body.stream) {
          const enc = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                enc.encode(
                  `event: message_start\ndata: ${JSON.stringify({
                    type: "message_start",
                    message: { id: "m1", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [], usage: { input_tokens: 12, output_tokens: 1 } },
                  })}\n\n`,
                ),
              );
              await streamGate;
              controller.enqueue(
                enc.encode(
                  `event: message_delta\ndata: ${JSON.stringify({
                    type: "message_delta",
                    delta: { stop_reason: "end_turn" },
                    usage: { output_tokens: 7 },
                  })}\n\n`,
                ),
              );
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return okClaudeJson("ok");
      },
    });

    const { provider } = hub1.store.ensurePooledProvider("claude");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const nowIso = new Date().toISOString();

    const a1 = hub1.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A1",
      email: "a1@example.com",
      accessToken: "at_1",
      refreshToken: "rt_1",
      expiresAt: futureIso,
    });
    hub1.store.updateProviderAccountQuota(
      a1.id,
      { windows: [{ name: "5h", usedPercent: 5, remainingPercent: 95, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );
    const a2 = hub1.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A2",
      email: "a2@example.com",
      accessToken: "at_2",
      refreshToken: "rt_2",
      expiresAt: futureIso,
    });
    hub1.store.updateProviderAccountQuota(
      a2.id,
      { windows: [{ name: "5h", usedPercent: 50, remainingPercent: 50, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );
    const ana = makeUser(hub1, "ana@example.com");

    // Start streaming request on A1.
    const streamRes = await hub1.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json", "x-helm-chat": "thr_stream_del" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, max_tokens: 16, messages: [{ role: "user", content: "stream" }] }),
      }),
    );
    expect(streamRes.status).toBe(200);

    // Delete A1 while the stream is still open, then let the stream finish.
    const delRes = await hub1.fetch(
      new Request(`https://hub.example.test/api/admin/providers/${provider.id}/accounts/${a1.id}`, {
        method: "DELETE",
        headers: { authorization: "Bearer r11-admin-secret" },
      }),
    );
    expect(delRes.status).toBe(200);
    releaseStream();
    const sseText = await streamRes.text();
    expect(sseText).toContain("message_delta");

    // Next turn of the same chat moves cleanly to A2.
    const turn2 = await hub1.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json", "x-helm-chat": "thr_stream_del" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "turn 2" }] }),
      }),
    );
    expect(turn2.status).toBe(200);
    expect(seenAuths[seenAuths.length - 1]).toBe("Bearer at_2");

    // Add a brand-new emptier A3 (99% room) before restart: chat MUST STILL stay on A2 AFTER Hub restart!
    const a3 = hub1.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "A3",
      email: "a3@example.com",
      accessToken: "at_3",
      refreshToken: "rt_3",
      expiresAt: futureIso,
    });
    hub1.store.updateProviderAccountQuota(
      a3.id,
      { windows: [{ name: "5h", usedPercent: 1, remainingPercent: 99, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );

    // Restart the Hub completely (close hub1, open hub2 on same SQLite DB).
    await hub1.close();
    servers.pop();

    const postRestartAuths: string[] = [];
    const hub2 = makeHub({
      dataDir: dir,
      dbPath,
      fetch: async (req) => {
        postRestartAuths.push(req.headers.get("authorization") ?? "");
        return okClaudeJson("after restart");
      },
    });

    const turn3 = await hub2.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json", "x-helm-chat": "thr_stream_del" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "turn 3" }] }),
      }),
    );
    expect(turn3.status).toBe(200);
    expect(postRestartAuths[0]).toBe("Bearer at_2");

    // All accounts resting: must return 429 hub_busy with the EARLIEST resetAt.
    const tEarly = new Date(Date.now() + 120_000).toISOString();
    const tLate = new Date(Date.now() + 600_000).toISOString();
    hub2.store.markProviderAccountError(a2.id, "HTTP 429", tLate);
    hub2.store.markProviderAccountError(a3.id, "HTTP 429", tEarly);

    const busyRes = await hub2.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "while busy" }] }),
      }),
    );
    expect(busyRes.status).toBe(429);
    const busyJson = (await busyRes.json()) as { error?: { type?: string; resetAt?: string } };
    expect(busyJson.error?.type).toBe("hub_busy");
    expect(busyJson.error?.resetAt).toBe(tEarly);
  });

  test("R11-Sound 3 (Legacy /p/<old-slug>): Old addresses keep answering, share affinity with /p/<type>, stay hidden, and cannot be hijacked", async () => {
    const dir = makeDir("helm-r11-legacy-");
    const dbPath = join(dir, "hub.db");
    const raw = buildDbAtVersion22(dbPath);
    raw.exec(`
      INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, created_at, updated_at)
      VALUES ('usr_ana', 'ana@example.com', 'Ana', 'person', 'wt_ana', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_c1', 'claude-team', 'Claude Team', 'claude', 1, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_c2', 'claude-alt', 'Claude Alt', 'claude', 1, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
        ('prv_x1', 'codex-work', 'Codex Work', 'codex', 1, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_a1', 'agy-main', 'Agy Main', 'antigravity', 1, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO hub_provider_accounts (
        id, provider_id, kind, label, email, account_id, project_id, access_token, expires_at, metadata_json, disabled, created_at, updated_at
      ) VALUES
        ('acc_c1', 'prv_c1', 'subscription', 'C1', 'c1@example.com', 'c1', NULL, 'at_c1', '2029-01-01T00:00:00.000Z', '{}', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('acc_c2', 'prv_c2', 'subscription', 'C2', 'c2@example.com', 'c2', NULL, 'at_c2', '2029-01-01T00:00:00.000Z', '{}', 0, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
        ('acc_x1', 'prv_x1', 'subscription', 'X1', 'x1@example.com', 'x1', NULL, 'at_x1', '2029-01-01T00:00:00.000Z', '{}', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('acc_a1', 'prv_a1', 'subscription', 'A1', 'a1@example.com', 'a1', 'proj-a1', 'at_a1', '2029-01-01T00:00:00.000Z', '{}', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);
    raw.close();

    const seenClaude: string[] = [];
    const hub = makeHub({
      dataDir: dir,
      dbPath,
      fetch: async (req) => {
        if (req.url.includes("anthropic.com/v1/messages")) {
          seenClaude.push(req.headers.get("authorization") ?? "");
          return okClaudeJson("ok");
        }
        if (req.url.includes("anthropic.com")) return Response.json({});
        if (req.url.includes("chatgpt.com")) return okCodexSse("ok");
        return okGeminiJson("ok");
      },
    });
    const anaKey = issueApiKey(hub.store, "usr_ana", "laptop").key;

    // 1. Old slugs keep answering across all three pooled types.
    const rC = await hub.fetch(
      new Request("https://hub.example.test/p/claude-team/v1/messages", {
        method: "POST",
        headers: { "x-api-key": anaKey, "content-type": "application/json", "x-helm-chat": "thr_shared" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    expect(rC.status).toBe(200);

    // Follow-up via canonical `/p/claude` shares affinity with `/p/claude-team`!
    const rC2 = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": anaKey, "content-type": "application/json", "x-helm-chat": "thr_shared" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "turn 2" }] }),
      }),
    );
    expect(rC2.status).toBe(200);
    expect(seenClaude[1]).toBe(seenClaude[0]);

    const rX = await hub.fetch(
      new Request("https://hub.example.test/p/codex-work/v1/responses", {
        method: "POST",
        headers: { authorization: `Bearer ${anaKey}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hi", stream: true }),
      }),
    );
    expect(rX.status).toBe(200);

    const rA = await hub.fetch(
      new Request("https://hub.example.test/p/agy-main/v1beta/models/gemini-2.5-pro:generateContent", {
        method: "POST",
        headers: { "x-goog-api-key": anaKey, "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      }),
    );
    expect(rA.status).toBe(200);

    // 2. Old slugs never appear in GET /api/providers.
    const listRes = await hub.fetch(
      new Request("https://hub.example.test/api/providers", { headers: { authorization: `Bearer ${anaKey}` } }),
    );
    const listText = await listRes.text();
    expect(listText).not.toContain("claude-team");
    expect(listText).not.toContain("codex-work");
    expect(listText).not.toContain("agy-main");

    // 3. Legacy slug cannot be stolen by an openai_compatible provider (409).
    const hijack = await hub.fetch(
      new Request("https://hub.example.test/api/admin/providers", {
        method: "POST",
        headers: { authorization: "Bearer r11-admin-secret", "content-type": "application/json" },
        body: JSON.stringify({
          slug: "claude-team",
          name: "Evil",
          type: "openai_compatible",
          config: { baseUrl: "https://evil.example.test/v1", apiKey: "sk-evil" },
        }),
      }),
    );
    expect(hijack.status).toBe(409);
  });

  test("R11-Sound 4 (R8-F5c & R8-F3 chat eviction isolation): Vendor account/org headers stripped everywhere & one user cannot evict another user's chats", async () => {
    const capturedHeaders: Headers[] = [];
    const hub = makeHub({
      fetch: async (req) => {
        capturedHeaders.push(new Headers(req.headers));
        if (req.url.includes("anthropic.com")) return okClaudeJson("ok");
        if (req.url.includes("chatgpt.com")) return okCodexSse("ok");
        return okGeminiJson("ok");
      },
    });
    const { provider: claude } = hub.store.ensurePooledProvider("claude");
    const { provider: codex } = hub.store.ensurePooledProvider("codex");
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const cAcc = hub.store.createProviderAccount({
      providerId: claude.id,
      kind: "subscription",
      label: "C",
      email: "c@example.com",
      accessToken: "at_c",
      expiresAt: futureIso,
    });
    hub.store.createProviderAccount({
      providerId: codex.id,
      kind: "subscription",
      label: "X",
      email: "x@example.com",
      accessToken: "at_x",
      expiresAt: futureIso,
    });
    const ana = makeUser(hub, "ana@example.com");
    const ben = makeUser(hub, "ben@example.com");

    const spoofHeaders = {
      "openai-organization": "org-spoof",
      "openai-project": "proj-spoof",
      "chatgpt-account-id": "acct-spoof",
      "chatgpt-session-token": "sess-spoof",
      "anthropic-organization-id": "anth-org-spoof",
      "anthropic-workspace-id": "anth-ws-spoof",
      "x-goog-user-project": "gcp-spoof",
      "x-organization-id": "gen-org-spoof",
      "x-account-id": "gen-acct-spoof",
      "x-workspace-id": "gen-ws-spoof",
      "x-project-id": "gen-proj-spoof",
      "x-helm-chat": "thr_hdr_test",
    };

    await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json", ...spoofHeaders },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    await hub.fetch(
      new Request("https://hub.example.test/p/codex/v1/responses", {
        method: "POST",
        headers: { authorization: `Bearer ${ana.key}`, "content-type": "application/json", ...spoofHeaders },
        body: JSON.stringify({ model: "gpt-5.3-codex", input: "hi", stream: true }),
      }),
    );

    expect(capturedHeaders.length).toBe(2);
    for (const h of capturedHeaders) {
      for (const k of Object.keys(spoofHeaders)) {
        expect(h.get(k)).toBeNull();
      }
    }

    // Per-user eviction isolation: Ana hitting her cap never evicts Ben's chat affinity.
    hub.store.setChatAccount(ben.user.id, claude.id, "ben_hash_1", cAcc.id, new Date(), 5);
    for (let i = 0; i < 12; i++) {
      hub.store.setChatAccount(ana.user.id, claude.id, `ana_hash_${i}`, cAcc.id, new Date(Date.now() + i * 1000), 5);
    }
    expect(hub.store.getChatAccount(ben.user.id, claude.id, "ben_hash_1")?.accountId).toBe(cAcc.id);
    const anaCount = (hub.store.raw.query("SELECT COUNT(*) AS n FROM hub_chat_accounts WHERE user_id = ?").get(ana.user.id) as { n: number }).n;
    expect(anaCount).toBe(5);
  });
});
