import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { gzipSync } from "node:zlib";
import { issueApiKey } from "../auth";
import { PEOPLE_DASHBOARD_SCRIPT } from "../people-dashboard";
import { mentionsAccountBehindHub } from "../providers/access";
import { createHubServer, type HubServer } from "../server";

/**
 * Security & Resilience Review — Round 12 (Hub Account Pools: vendor error passthrough/redaction,
 * ReDoS, split/gzip streams, 50-chat real-HTTP race & restart, and member/people surface audit).
 *
 * Tests prefixed with `R12-F*` assert the required property and FAIL on `xd/pools` @ 348a5cfc.
 * Tests prefixed with `R12-Sound*` verify properties that held up under attack.
 */

const servers: HubServer[] = [];
const bunServers: Array<{ stop: (force?: boolean) => void }> = [];
const dirs: string[] = [];

function makeDir(prefix = "helm-r12-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeHub(opts: {
  dataDir?: string;
  dbPath?: string;
  fetch?: (req: Request) => Promise<Response>;
} = {}): HubServer {
  const dataDir = opts.dataDir ?? makeDir();
  const srv = createHubServer({
    dataDir,
    dbPath: opts.dbPath ?? join(dataDir, "hub.db"),
    publicUrl: "https://hub.example.test",
    adminKey: "r12-admin-secret",
    finishAnswersMs: 200,
    fetch: opts.fetch ?? (async () => new Response("unexpected fetch", { status: 500 })),
    log: () => {},
  });
  servers.push(srv);
  return srv;
}

function makeUser(
  hub: HubServer,
  email: string,
  role: "person" | "editor" | "admin" = "person",
) {
  const user = hub.store.createUser({
    email,
    name: email.split("@")[0]!,
    role,
    allowedProviders: [],
    monthlyTokenLimit: null,
  });
  const key = issueApiKey(hub.store, user.id, "laptop");
  return { user, key: key.key };
}

afterEach(async () => {
  while (servers.length) {
    const s = servers.pop()!;
    await s.close().catch(() => {});
  }
  while (bunServers.length) {
    bunServers.pop()!.stop(true);
  }
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

// ===========================================================================
// FAILING PROOFS — R12-F1 .. R12-F3
// ===========================================================================

describe("Round 12 Attack — Vendor Error Filter, ReDoS & Stream Bypasses", () => {
  test("R12-F1 [HIGH]: mentionsAccountBehindHub must NOT exhibit quadratic ReDoS on large hyphenated error bodies (60 KB < 50 ms; 5 MB would hang Hub for >1h)", () => {
    // 60 KB of "a-a-a-..." has 30,000 word boundaries and no '@'; email regex `/\b[a-z0-9._%+-]+@.../`
    // backtracks O(N^2), taking ~850 ms at 60 KB (~10 s at 200 KB, >1.5 hours at 5 MB).
    const small = "a-".repeat(10_000); // 20 KB
    const medium = "a-".repeat(30_000); // 60 KB

    const t0 = performance.now();
    expect(mentionsAccountBehindHub(small, ["acc_1", "exec@corp.example"])).toBe(false);
    const ms20k = performance.now() - t0;

    const t1 = performance.now();
    expect(mentionsAccountBehindHub(medium, ["acc_1", "exec@corp.example"])).toBe(false);
    const ms60k = performance.now() - t1;

    // Linear scan on 60 KB takes < 5 ms (and 60KB/20KB ratio <= 4); quadratic takes ~800+ ms (~9x ratio).
    expect(ms60k).toBeLessThan(50);
    expect(ms60k / Math.max(1, ms20k)).toBeLessThan(5);
  });

  test("R12-F2a [HIGH]: Common admin account label 'Max' must NOT redact Anthropic's real 400 max_tokens context-limit error (breaks Claude Code auto-compaction)", async () => {
    const realAnthropicContextErr = JSON.stringify({
      type: "error",
      error: {
        type: "invalid_request_error",
        message:
          "input length and max_tokens exceed context limit: 195000 + 8192 > 200000, decrease input length or max_tokens and try again",
      },
    });
    const hub = makeHub({
      fetch: async () =>
        new Response(realAnthropicContextErr, {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Max",
      email: "owner@corp.example.test",
      accessToken: "at_max",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const ana = makeUser(hub, "ana@example.com");

    const res = await hub.fetch(
      new Request("https://hub.example.test/p/claude/v1/messages", {
        method: "POST",
        headers: { "x-api-key": ana.key, "content-type": "application/json" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 8192, messages: [{ role: "user", content: "long chat" }] }),
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.text();
    // Exact Anthropic message must pass through so Claude Code compacts the conversation instead of getting stuck.
    expect(body).toBe(realAnthropicContextErr);
  });

  test("R12-F2b [HIGH]: Common admin account label 'Pro' must NOT redact Google's real 400 context-limit error naming gemini-2.5-pro", async () => {
    const realGeminiContextErr = JSON.stringify({
      error: {
        code: 400,
        status: "INVALID_ARGUMENT",
        message: "The input token count (1100000) exceeds the maximum number of tokens allowed (1048576) for model gemini-2.5-pro.",
      },
    });
    const hub = makeHub({
      fetch: async () =>
        new Response(realGeminiContextErr, {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    });
    const { provider } = hub.store.ensurePooledProvider("antigravity");
    hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Pro",
      email: "owner@corp.example.test",
      projectId: "proj-clean-1",
      accessToken: "at_pro",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const ana = makeUser(hub, "ana@example.com");

    const res = await hub.fetch(
      new Request("https://hub.example.test/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
        method: "POST",
        headers: { "x-goog-api-key": ana.key, "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "long chat" }] }] }),
      }),
    );
    expect(res.status).toBe(400);
    const body = await res.text();
    expect(body).toBe(realGeminiContextErr);
  });

  test("R12-F3a [HIGH]: Real vendor 400/404 errors naming GCP project numbers, OpenAI Usage Tier / org settings URLs, or Anthropic account tier/OAuth must be redacted", () => {
    const realLeakingErrors = [
      // Google Cloud / Antigravity numeric project number (not in `projects/<id>` slash format)
      JSON.stringify({
        error: {
          code: 400,
          status: "INVALID_ARGUMENT",
          message: "API has not been used in project 849201938472 before or it is disabled.",
        },
      }),
      JSON.stringify({
        error: {
          code: 404,
          status: "NOT_FOUND",
          message: "Consumer 'project_number:849201938472' does not have access to model gemini-4-neon.",
        },
      }),
      // OpenAI / Codex account tier + org settings URL
      JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "model_not_found",
          message: "This model requires Usage Tier 3 or higher. See https://platform.openai.com/settings/organization/limits",
        },
      }),
      JSON.stringify({
        error: {
          type: "invalid_request_error",
          code: "unsupported_value",
          message: "Your account must be verified to stream this model.",
        },
      }),
      // Anthropic / Claude account tier + limits URL
      JSON.stringify({
        type: "error",
        error: {
          type: "invalid_request_error",
          message: "This model is not available on your current tier (Tier 1). Please check your account limits at https://console.anthropic.com/settings/limits",
        },
      }),
    ];

    const leaked = realLeakingErrors.filter((raw) => !mentionsAccountBehindHub(raw, []));
    expect(leaked).toEqual([]);
  });

  test("R12-F3b [HIGH]: Google HTTP 200 JSON-array error payload ([{ error: ... }]) must NOT bypass stream/JSON error redaction", async () => {
    const rawArrayError = JSON.stringify([
      {
        error: {
          code: 403,
          status: "PERMISSION_DENIED",
          message: "Permission denied on projects/corp-secret-99421 for exec-private@corp.example.test",
        },
      },
    ]);
    const hub = makeHub({
      fetch: async () =>
        new Response(rawArrayError, {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    const { provider } = hub.store.ensurePooledProvider("antigravity");
    hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Corp Agy",
      email: "exec-private@corp.example.test",
      projectId: "corp-secret-99421",
      accessToken: "at_agy",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const ana = makeUser(hub, "ana@example.com");

    const res = await hub.fetch(
      new Request("https://hub.example.test/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
        method: "POST",
        headers: { "x-goog-api-key": ana.key, "content-type": "application/json" },
        body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      }),
    );
    const text = await res.text();
    expect(text).not.toContain("corp-secret-99421");
    expect(text).not.toContain("exec-private@corp.example.test");
  });
});

// ===========================================================================
// SOUNDNESS PROOFS — SPLIT/GZIP STREAMS, 50-CHAT REAL-HTTP RACE & RESTART, PEOPLE/MEMBER AUDIT
// ===========================================================================

describe("Round 12 Soundness — Split/Gzip Streams, 50-Chat Multi-Server Race & Restart, Member/People Audit", () => {
  test("R12-Sound 1 (Split chunks & gzip): SSE account errors split across chunks or gzip-compressed over real HTTP are redacted; safe 400 passes verbatim", async () => {
    const fakeAi = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const mode = req.headers.get("x-test-mode") ?? "";
        if (mode === "split-sse") {
          const enc = new TextEncoder();
          // Split the account-leaking SSE error right through the middle of "org_secret_777" and the JSON.
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(enc.encode('event: error\ndata: {"type":"error","error":{"type":"permission_error","message":"Account org_sec'));
              await Bun.sleep(10);
              controller.enqueue(enc.encode('ret_777 suspended for billing"}}\n\n'));
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        if (mode === "gzip-sse") {
          const sse =
            'event: error\ndata: {"type":"error","error":{"type":"billing_error","message":"Organization org_gz_888 credit balance exhausted"}}\n\n';
          return new Response(gzipSync(Buffer.from(sse)), {
            status: 200,
            headers: { "content-type": "text/event-stream", "content-encoding": "gzip" },
          });
        }
        if (mode === "gzip-400-account") {
          const body = JSON.stringify({
            type: "error",
            error: { type: "invalid_request_error", message: "Organization org_gz_400 suspended" },
          });
          return new Response(gzipSync(Buffer.from(body)), {
            status: 400,
            headers: { "content-type": "application/json", "content-encoding": "gzip" },
          });
        }
        // Safe 400 context-length error (passes verbatim when no colliding account label)
        return Response.json(
          { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 210000 tokens > 200000 maximum" } },
          { status: 400 },
        );
      },
    });
    bunServers.push(fakeAi);

    const hub = makeHub({
      fetch: (req) => {
        const u = new URL(req.url);
        const rewritten = `http://127.0.0.1:${fakeAi.port}${u.pathname}${u.search}`;
        return fetch(new Request(rewritten, { method: req.method, headers: req.headers, body: req.body }));
      },
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Primary Seat",
      email: "seat1@corp.example.test",
      accessToken: "at_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const ana = makeUser(hub, "ana@example.com");

    const call = (mode: string) =>
      hub.fetch(
        new Request("https://hub.example.test/p/claude/v1/messages", {
          method: "POST",
          headers: { "x-api-key": ana.key, "content-type": "application/json", "x-test-mode": mode },
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
        }),
      );

    const splitText = await (await call("split-sse")).text();
    expect(splitText).not.toContain("org_secret_777");
    expect(splitText).toContain("hub_account_refused");

    const gzSseText = await (await call("gzip-sse")).text();
    expect(gzSseText).not.toContain("org_gz_888");
    expect(gzSseText).not.toContain("credit balance");

    const gz400Res = await call("gzip-400-account");
    const gz400Text = await gz400Res.text();
    expect(gz400Text).not.toContain("org_gz_400");

    const safe400Res = await call("safe-400");
    expect(safe400Res.status).toBe(400);
    expect(await safe400Res.text()).toContain("prompt is too long: 210000 tokens > 200000 maximum");
  });

  test("R12-Sound 2 (Two real Hub HTTP lifecycles + fake AI server): 50 chats, 3 accounts, 1 rests, 1 removed mid-wave, Hub restarts — all 150 requests answer, keep affinity when possible, and log usage exactly once", async () => {
    const dir = makeDir("helm-r12-race50-");
    const dbPath = join(dir, "hub.db");

    let phase = 1;
    const fakeAi = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const auth = req.headers.get("authorization") ?? "";
        const acct = auth.replace(/^Bearer\s+/i, "");
        // Small jitter to induce real async interleaving across 50 concurrent TCP requests.
        await Bun.sleep(2 + (acct.charCodeAt(acct.length - 1) % 4));
        if (phase === 2 && acct === "at_1") {
          return Response.json(
            { type: "error", error: { type: "rate_limit_error", message: "rate limited" } },
            { status: 429, headers: { "retry-after": "600" } },
          );
        }
        return Response.json({
          id: "msg_ok",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: `served-by:${acct}` }],
          usage: { input_tokens: 10, output_tokens: 5 },
        });
      },
    });
    bunServers.push(fakeAi);

    const forwardToFakeAi = (req: Request) => {
      const u = new URL(req.url);
      return fetch(new Request(`http://127.0.0.1:${fakeAi.port}${u.pathname}${u.search}`, {
        method: req.method,
        headers: req.headers,
        body: req.body,
      }));
    };

    // --- Hub Process / Lifecycle #1 (real listening HTTP server) ---
    const hub1 = makeHub({ dataDir: dir, dbPath, fetch: forwardToFakeAi });
    const listener1 = hub1.listen(0, "127.0.0.1");
    const hub1Base = `http://127.0.0.1:${listener1.port}`;

    const { provider } = hub1.store.ensurePooledProvider("claude");
    const nowIso = new Date().toISOString();
    const futureIso = new Date(Date.now() + 3_600_000).toISOString();
    const accounts = ["1", "2", "3"].map((n) => {
      const acc = hub1.store.createProviderAccount({
        providerId: provider.id,
        kind: "subscription",
        label: `Seat ${n}`,
        email: `seat${n}@corp.example.test`,
        accessToken: `at_${n}`,
        expiresAt: futureIso,
      });
      hub1.store.updateProviderAccountQuota(
        acc.id,
        { windows: [{ name: "5h", usedPercent: 20, remainingPercent: 80, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
        nowIso,
      );
      return acc;
    });
    const ana = makeUser(hub1, "ana@example.com");

    const sendChat = async (base: string, chatId: string, turn: number): Promise<string> => {
      const res = await fetch(`${base}/p/claude/v1/messages`, {
        method: "POST",
        headers: {
          "x-api-key": ana.key,
          "content-type": "application/json",
          "x-helm-chat": chatId,
        },
        body: JSON.stringify({
          model: "claude-sonnet-4-6",
          max_tokens: 16,
          messages: [{ role: "user", content: `${chatId} turn ${turn}` }],
        }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as { content?: Array<{ text?: string }> };
      const text = data.content?.[0]?.text ?? "";
      expect(text.startsWith("served-by:")).toBe(true);
      return text.slice("served-by:".length);
    };

    const chatIds = Array.from({ length: 50 }, (_, i) => `thr_race_${i}`);

    // Phase 1: 50 concurrent new chats on Hub #1 -> all 50 answer, spread across all 3 accounts.
    const turn1 = await Promise.all(chatIds.map((id) => sendChat(hub1Base, id, 1)));
    expect(new Set(turn1).size).toBe(3);
    expect(
      (hub1.store.raw.query("SELECT COUNT(*) AS n FROM hub_usage_logs WHERE user_id = ?").get(ana.user.id) as { n: number }).n,
    ).toBe(50);

    // Phase 2: 50 concurrent Turn 2 requests while Account 1 rests (429) AND Account 2 is deleted mid-wave!
    phase = 2;
    const deleteA2 = (async () => {
      await Bun.sleep(4);
      const delRes = await fetch(`${hub1Base}/api/admin/providers/${provider.id}/accounts/${accounts[1]!.id}`, {
        method: "DELETE",
        headers: { authorization: "Bearer r12-admin-secret" },
      });
      expect(delRes.status).toBe(200);
    })();
    const [turn2] = await Promise.all([
      Promise.all(chatIds.map((id) => sendChat(hub1Base, id, 2))),
      deleteA2,
    ]);

    // Every chat that was on A3 (never rested, never deleted) MUST have stayed on A3!
    for (let i = 0; i < chatIds.length; i++) {
      if (turn1[i] === "at_3") {
        expect(turn2[i]).toBe("at_3");
      }
    }
    expect(
      (hub1.store.raw.query("SELECT COUNT(*) AS n FROM hub_usage_logs WHERE user_id = ?").get(ana.user.id) as { n: number }).n,
    ).toBe(100);

    // Add a brand-new emptier Account 4 (99% room) before restarting the Hub!
    const acc4 = hub1.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "Seat 4",
      email: "seat4@corp.example.test",
      accessToken: "at_4",
      expiresAt: futureIso,
    });
    hub1.store.updateProviderAccountQuota(
      acc4.id,
      { windows: [{ name: "5h", usedPercent: 1, remainingPercent: 99, resetAt: futureIso }], fetchedAt: nowIso, source: "poll" },
      nowIso,
    );

    // --- Restart: stop Hub #1, launch Hub #2 on the SAME SQLite DB ---
    await hub1.close();
    servers.pop();

    phase = 3;
    const hub2 = makeHub({ dataDir: dir, dbPath, fetch: forwardToFakeAi });
    const listener2 = hub2.listen(0, "127.0.0.1");
    const hub2Base = `http://127.0.0.1:${listener2.port}`;

    // Phase 3: 50 concurrent Turn 3 requests on Hub #2 -> all 50 answer, and every chat that landed on A3
    // in Turn 2 MUST stay on A3 after restart (even though A4 has 99% room!).
    const turn3 = await Promise.all(chatIds.map((id) => sendChat(hub2Base, id, 3)));
    for (let i = 0; i < chatIds.length; i++) {
      if (turn2[i] === "at_3") {
        expect(turn3[i]).toBe("at_3");
      }
    }
    // Total usage across all 3 phases (50 * 3) MUST be exactly 150 (never double-counted, never dropped).
    expect(
      (hub2.store.raw.query("SELECT COUNT(*) AS n FROM hub_usage_logs WHERE user_id = ?").get(ana.user.id) as { n: number }).n,
    ).toBe(150);
  });

  test("R12-Sound 3 (People page & all member-visible endpoints): ZERO account IDs, labels, emails, or account counts reach person/editor", async () => {
    const hub = makeHub({
      fetch: async () =>
        Response.json({
          id: "m1",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 10, output_tokens: 5 },
        }),
    });
    const { provider } = hub.store.ensurePooledProvider("claude");
    const acc1 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "SecretLabelOne",
      email: "secret-one@corp.example.test",
      accountId: "org_secret_one",
      accessToken: "at_1",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    const acc2 = hub.store.createProviderAccount({
      providerId: provider.id,
      kind: "subscription",
      label: "SecretLabelTwo",
      email: "secret-two@corp.example.test",
      accountId: "org_secret_two",
      accessToken: "at_2",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const person = makeUser(hub, "person@example.com", "person");
    const editor = makeUser(hub, "editor@example.com", "editor");

    // Generate usage for both roles.
    for (const u of [person, editor]) {
      const r = await hub.fetch(
        new Request("https://hub.example.test/p/claude/v1/messages", {
          method: "POST",
          headers: { "x-api-key": u.key, "content-type": "application/json" },
          body: JSON.stringify({ model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
        }),
      );
      expect(r.status).toBe(200);
    }

    const forbidden = [
      acc1.id,
      acc2.id,
      "SecretLabelOne",
      "SecretLabelTwo",
      "secret-one@corp.example.test",
      "secret-two@corp.example.test",
      "org_secret_one",
      "org_secret_two",
      '"accountCount"',
      '"activeAccountCount"',
      '"byAccount"',
      '"accountId"',
      '"accountLabel"',
      '"accountEmail"',
    ];

    const memberRoutes = [
      "/api/providers",
      "/api/usage",
      "/api/usage/analytics",
      "/api/usage/logs",
      "/api/me",
      "/api/me/audit",
      "/api/session",
      "/api/company",
    ];
    for (const u of [person, editor]) {
      for (const path of memberRoutes) {
        const res = await hub.fetch(
          new Request(`https://hub.example.test${path}`, {
            headers: { authorization: `Bearer ${u.key}` },
          }),
        );
        expect(res.status).toBe(200);
        const body = await res.text();
        for (const needle of forbidden) {
          expect(body).not.toContain(needle);
        }
      }
      // Admin People endpoints must be forbidden (403) to non-admins.
      for (const adminPath of ["/api/admin/users", "/api/admin/people", "/api/admin/providers"]) {
        const res = await hub.fetch(
          new Request(`https://hub.example.test${adminPath}`, {
            headers: { authorization: `Bearer ${u.key}` },
          }),
        );
        expect(res.status).toBe(403);
      }
    }

    // Even the rendered People page provider selector (admin UI) displays provider names only, never account names/emails/counts.
    const sandbox = vm.createContext({});
    const HelmPeople = vm.runInContext(`${PEOPLE_DASHBOARD_SCRIPT}; HelmPeople;`, sandbox) as {
      providerCheckboxes: (
        providers: unknown[],
        selected: string[],
        attrName: string,
        attrVal: string,
        h: { esc: (s: string) => string },
      ) => string;
    };
    const adminProvs = await (
      await hub.fetch(
        new Request("https://hub.example.test/api/admin/providers", {
          headers: { authorization: "Bearer r12-admin-secret" },
        }),
      )
    ).json();
    const peopleHtml = HelmPeople.providerCheckboxes(
      (adminProvs as { items: unknown[] }).items,
      ["claude"],
      "data-prov-check-for",
      person.user.id,
      { esc: (s: string) => String(s) },
    );
    expect(peopleHtml).toContain("Claude");
    for (const needle of [acc1.id, acc2.id, "SecretLabelOne", "SecretLabelTwo", "secret-one@corp.example.test", "secret-two@corp.example.test"]) {
      expect(peopleHtml).not.toContain(needle);
    }
  });
});
