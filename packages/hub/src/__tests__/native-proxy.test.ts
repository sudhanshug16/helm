import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HubBirdseyeUsageOverviewSchema,
  HubIdentitySchema,
  HubProviderAccountSummarySchema,
  HubProviderSummarySchema,
  HubUserBudgetStatusSchema,
} from "@helm/protocol";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { call, createUser, sse, type Json } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeHub(opts: Partial<HubServerOptions> = {}): HubServer {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-native-"));
  const hub = createHubServer({
    dataDir: dir,
    publicUrl: "https://hub.test",
    env: {},
    log: () => {},
    ...opts,
  });
  cleanups.push(async () => {
    await hub.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return hub;
}

function makeFakeJwt(payload: Record<string, unknown>): string {
  const b64 = (obj: Record<string, unknown>) =>
    Buffer.from(JSON.stringify(obj), "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${b64({ alg: "RS256", typ: "JWT" })}.${b64(payload)}.fake_sig`;
}

describe("native CLIProxyAPI: provider CRUD, discovery, and OAuth flows", () => {
  test("admin CRUD, slug validation, member filtering, and OAuth start -> complete for Claude, Codex, Antigravity", async () => {
    const secrets = [
      "sk-or-secret-key-999",
      "hdr-secret-abc",
      "test-agy-oauth-secret-xyz",
      "claude_at_1",
      "claude_rt_1",
      "codex_at_1",
      "codex_rt_1",
      "agy_at_1",
      "agy_rt_1",
      "second_at_secret",
      "second_rt_secret",
    ];
    let onboardPolls = 0;

    const fakeFetch = async (req: Request): Promise<Response> => {
      const url = new URL(req.url);

      // --- Claude OAuth + profile + usage ---
      if (url.hostname === "platform.claude.com" && url.pathname === "/v1/oauth/token") {
        const body = JSON.parse(await req.text()) as Json;
        expect(body.grant_type).toBe("authorization_code");
        expect(body.code).toBe("claude_code_xyz");
        return Response.json({
          access_token: "claude_at_1",
          refresh_token: "claude_rt_1",
          token_type: "Bearer",
          expires_in: 3600,
          account: { uuid: "acct_claude_1", email_address: "claude-team@example.com" },
          organization: { uuid: "org_1", name: "Acme", organization_type: "team", rate_limit_tier: "claude_max_20x" },
        });
      }
      if (url.hostname === "api.anthropic.com" && url.pathname === "/api/oauth/usage") {
        return Response.json({
          five_hour: { utilization: 25, resets_at: "2026-12-26T17:00:00.000Z" },
          seven_day: { utilization: 10, resets_at: "2027-01-01T00:00:00.000Z" },
          seven_day_opus: { utilization: 40, resets_at: "2027-01-01T00:00:00.000Z" },
          extra_usage: { is_enabled: true, monthly_limit: 500, used_credits: 12, utilization: 2.4 },
        });
      }

      // --- Codex OAuth + usage ---
      if (url.hostname === "auth.openai.com" && url.pathname === "/oauth/token") {
        const form = new URLSearchParams(await req.text());
        expect(form.get("code")).toBe("codex_code_123");
        const idToken = makeFakeJwt({
          email: "codex-team@example.com",
          "https://api.openai.com/auth": {
            chatgpt_account_id: "chatgpt_acct_42",
            chatgpt_plan_type: "pro",
            chatgpt_user_id: "user_42",
          },
        });
        return Response.json({
          access_token: "codex_at_1",
          refresh_token: "codex_rt_1",
          id_token: idToken,
          expires_in: 3600,
        });
      }
      if (url.hostname === "chatgpt.com" && url.pathname === "/backend-api/wham/usage") {
        expect(req.headers.get("chatgpt-account-id")).toBe("chatgpt_acct_42");
        return Response.json({
          plan_type: "pro",
          rate_limit: {
            allowed: true,
            limit_reached: false,
            primary_window: { used_percent: 15, limit_window_seconds: 18_000, reset_after_seconds: 9000 },
            secondary_window: { used_percent: 33, limit_window_seconds: 604_800, reset_after_seconds: 400_000 },
          },
          credits: { has_credits: true, unlimited: false, balance: 42 },
        });
      }

      // --- Antigravity OAuth + userinfo + onboarding + quota ---
      if (url.hostname === "oauth2.googleapis.com" && url.pathname === "/token") {
        return Response.json({
          access_token: "agy_at_1",
          refresh_token: "agy_rt_1",
          expires_in: 3600,
        });
      }
      if (url.hostname === "www.googleapis.com" && url.pathname === "/oauth2/v2/userinfo") {
        return Response.json({ email: "agy-team@example.com", id: "google_sub_9" });
      }
      if (url.pathname === "/v1internal:loadCodeAssist") {
        return Response.json({
          allowedTiers: [{ id: "standard-tier", isDefault: true }],
        });
      }
      if (url.pathname === "/v1internal:onboardUser") {
        return Response.json({ name: "operations/onboard-1", done: false });
      }
      if (url.pathname === "/v1internal/operations/onboard-1") {
        onboardPolls += 1;
        return Response.json({
          name: "operations/onboard-1",
          done: true,
          response: { cloudaicompanionProject: { id: "proj-antigravity-7" } },
        });
      }
      if (url.pathname === "/v1internal:retrieveUserQuotaSummary") {
        return Response.json({
          buckets: [
            { modelId: "gemini-2.5-pro", tokenType: "REQUESTS", remainingFraction: 0.75, resetTime: "2026-12-27T00:00:00.000Z" },
          ],
        });
      }

      return new Response(`unexpected upstream call: ${req.method} ${req.url}`, { status: 500 });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const member = await createUser(hub, "member@example.com", { allowedProviders: ["claude-team", "codex"] });

    // 1. Validation & provider CRUD
    expect(
      (
        await call(hub, "POST", "/api/admin/providers", {
          key: hub.adminKey,
          body: { slug: "compat-bad", name: "Bad", type: "openai_compatible", config: { baseUrl: "https://api.example.com/v1" } },
        })
      ).status,
    ).toBe(400);

    const pClaude = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: { slug: "claude-team", name: "Claude Team", type: "claude" },
    });
    expect(pClaude.status).toBe(201);
    expect(HubProviderSummarySchema.parse(pClaude.json.provider)).toMatchObject({
      slug: "claude-team",
      endpointUrl: "https://hub.test/p/claude-team",
      protocol: "anthropic",
    });

    // Duplicate slug -> 409
    expect(
      (await call(hub, "POST", "/api/admin/providers", { key: hub.adminKey, body: { slug: "claude-team", type: "claude" } })).status,
    ).toBe(409);

    const pCodex = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: { slug: "codex-main", name: "Codex", type: "codex" },
    });
    expect(pCodex.status).toBe(201);

    const pAgy = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: {
        slug: "agy-main",
        name: "Antigravity",
        type: "antigravity",
        config: {
          clientVariant: "consumer",
          oauthClientId: "test-agy-oauth-client-id",
          oauthClientSecret: "test-agy-oauth-secret-xyz",
        },
      },
    });
    expect(pAgy.status).toBe(201);
    expect(pAgy.json.provider).toMatchObject({
      configSummary: {
        clientVariant: "consumer",
        oauthClientId: "test-agy-oauth-client-id",
        hasOAuthClientSecret: true,
      },
    });

    // PATCH with blank oauthClientSecret preserves the stored secret.
    const patchedAgy = await call(hub, "PATCH", "/api/admin/providers/agy-main", {
      key: hub.adminKey,
      body: { config: { oauthClientSecret: "" } },
    });
    expect(patchedAgy.status).toBe(200);
    expect(hub.store.getProviderBySlug("agy-main")?.config.oauthClientSecret).toBe("test-agy-oauth-secret-xyz");

    // Zero-config Antigravity provider works out of the box using built-in default desktop client.
    const pAgyDefault = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: { slug: "agy-default", name: "Antigravity Default", type: "antigravity" },
    });
    expect(pAgyDefault.status).toBe(201);
    const defaultStart = await call(hub, "POST", "/api/admin/providers/agy-default/oauth/start", {
      key: hub.adminKey,
    });
    expect(defaultStart.status).toBe(200);
    expect(String(defaultStart.json.authorizeUrl)).toContain("accounts.google.com/o/oauth2/v2/auth");
    expect((await call(hub, "DELETE", "/api/admin/providers/agy-default", { key: hub.adminKey })).status).toBe(200);

    // Partial custom override (clientId without clientSecret) returns 400.
    const pAgyPartial = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: { slug: "agy-partial", name: "Antigravity Partial", type: "antigravity", config: { oauthClientId: "only-id" } },
    });
    expect(pAgyPartial.status).toBe(201);
    const partialStart = await call(hub, "POST", "/api/admin/providers/agy-partial/oauth/start", {
      key: hub.adminKey,
    });
    expect(partialStart.status).toBe(400);
    expect(String(partialStart.json.error)).toMatch(/both client ID and client secret/i);
    expect((await call(hub, "DELETE", "/api/admin/providers/agy-partial", { key: hub.adminKey })).status).toBe(200);

    const pCompat = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: {
        slug: "or-compat",
        name: "OpenRouter",
        type: "openai_compatible",
        config: {
          baseUrl: "https://openrouter.ai/api/v1",
          apiKey: "sk-or-secret-key-999",
          headers: { "X-Secret": "hdr-secret-abc" },
          models: ["openai/gpt-5.2"],
        },
      },
    });
    expect(pCompat.status).toBe(201);

    // PATCH by slug with blank apiKey preserves existing key.
    const patchedCompat = await call(hub, "PATCH", "/api/admin/providers/or-compat", {
      key: hub.adminKey,
      body: { name: "OpenRouter Live", config: { apiKey: "", models: ["openai/gpt-5.3-codex"] } },
    });
    expect(patchedCompat.status).toBe(200);
    expect(hub.store.getProviderBySlug("or-compat")?.config.apiKey).toBe("sk-or-secret-key-999");

    // Another server needs a key of its own, and gets neither the saved key nor the saved headers.
    const moveCompat = (config: Json) => call(hub, "PATCH", "/api/admin/providers/or-compat", { key: hub.adminKey, body: { config } });
    for (const apiKey of [undefined, ""]) {
      const moved = await moveCompat({ baseUrl: "https://typed.example/v1", ...(apiKey === undefined ? {} : { apiKey }) });
      expect(moved.status).toBe(400);
      expect(String(moved.json.error)).toContain("Enter the API key");
    }
    expect((await moveCompat({ baseUrl: "https://openrouter.ai/api/v1/" })).status).toBe(200);
    expect(hub.store.getProviderBySlug("or-compat")?.config).toMatchObject({ apiKey: "sk-or-secret-key-999", headers: { "X-Secret": "hdr-secret-abc" } });
    expect((await moveCompat({ baseUrl: "https://typed.example/v1", apiKey: "typed-key" })).status).toBe(200);
    expect(hub.store.getProviderBySlug("or-compat")?.config).toMatchObject({ baseUrl: "https://typed.example/v1", apiKey: "typed-key", headers: {} });
    await moveCompat({ baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-or-secret-key-999", headers: { "X-Secret": "hdr-secret-abc" } });

    // 2. Member `GET /api/providers` respects `allowedProviders` (matches slug "claude-team" + type "codex").
    const memberProviders = await call(hub, "GET", "/api/providers", { key: member.key });
    expect(memberProviders.status).toBe(200);
    expect((memberProviders.json.items as Json[]).map((p) => p.slug).sort()).toEqual(["claude-team", "codex-main"]);

    // 3. Claude OAuth start -> state mismatch rejected -> valid `code#state` succeeds -> replay rejected.
    const cStart = await call(hub, "POST", "/api/admin/providers/claude-team/oauth/start", {
      key: hub.adminKey,
      body: { label: "Claude Seat 1" },
    });
    expect(cStart.status).toBe(200);
    expect(cStart.json).toMatchObject({ callbackPort: 54545, callbackPath: "/callback", providerType: "claude" });

    const cMissingStateUrl = await call(hub, "POST", "/api/admin/providers/claude-team/oauth/complete", {
      key: hub.adminKey,
      body: { sessionId: cStart.json.sessionId, callbackUrl: "http://localhost:54545/callback?code=claude_code_xyz" },
    });
    expect(cMissingStateUrl.status).toBe(400);

    const cMissingStateCode = await call(hub, "POST", "/api/admin/providers/claude-team/oauth/complete", {
      key: hub.adminKey,
      body: { sessionId: cStart.json.sessionId, code: "claude_code_xyz" },
    });
    expect(cMissingStateCode.status).toBe(400);

    const cWrongState = await call(hub, "POST", "/api/admin/providers/claude-team/oauth/complete", {
      key: hub.adminKey,
      body: { sessionId: cStart.json.sessionId, code: "claude_code_xyz#wrong_state" },
    });
    expect(cWrongState.status).toBe(400);

    const cDone = await call(hub, "POST", "/api/admin/providers/claude-team/oauth/complete", {
      key: hub.adminKey,
      body: { sessionId: cStart.json.sessionId, code: `claude_code_xyz#${cStart.json.state}` },
    });
    expect(cDone.status).toBe(201);
    const claudeAcct = HubProviderAccountSummarySchema.parse(cDone.json.account);
    expect(claudeAcct).toMatchObject({
      label: "Claude Seat 1",
      email: "claude-team@example.com",
      planType: "claude_max_20x",
    });
    expect(claudeAcct.quota?.windows.find((w) => w.name === "5h")?.usedPercent).toBe(25);
    expect(claudeAcct.quota?.extraUsage?.enabled).toBe(true);

    // Replaying consumed session -> 400
    expect(
      (
        await call(hub, "POST", "/api/admin/providers/claude-team/oauth/complete", {
          key: hub.adminKey,
          body: { sessionId: cStart.json.sessionId, code: `claude_code_xyz#${cStart.json.state}` },
        })
      ).status,
    ).toBe(400);

    // 4. Codex OAuth start -> complete with full redirect URL.
    const xStart = await call(hub, "POST", "/api/admin/providers/codex-main/oauth/start", { key: hub.adminKey });
    expect(xStart.status).toBe(200);
    expect(xStart.json).toMatchObject({ callbackPort: 1455, callbackPath: "/auth/callback", providerType: "codex" });
    const xDone = await call(hub, "POST", "/api/admin/providers/codex-main/oauth/complete", {
      key: hub.adminKey,
      body: {
        sessionId: xStart.json.sessionId,
        callbackUrl: `http://localhost:1455/auth/callback?code=codex_code_123&state=${xStart.json.state}`,
      },
    });
    expect(xDone.status).toBe(201);
    expect(HubProviderAccountSummarySchema.parse(xDone.json.account)).toMatchObject({
      email: "codex-team@example.com",
      accountId: "chatgpt_acct_42",
      planType: "pro",
    });

    // 5. Antigravity OAuth start -> complete with loadCodeAssist + onboardUser poll + quota poll.
    const aStart = await call(hub, "POST", "/api/admin/providers/agy-main/oauth/start", { key: hub.adminKey });
    expect(aStart.status).toBe(200);
    expect(aStart.json).toMatchObject({ callbackPort: 51121, callbackPath: "/oauth-callback", providerType: "antigravity" });
    const aDone = await call(hub, "POST", "/api/admin/providers/agy-main/oauth/complete", {
      key: hub.adminKey,
      body: {
        sessionId: aStart.json.sessionId,
        callbackUrl: `http://localhost:51121/oauth-callback?code=agy_code&state=${aStart.json.state}`,
      },
    });
    expect(aDone.status).toBe(201);
    expect(onboardPolls).toBe(1);
    const agyAcct = HubProviderAccountSummarySchema.parse(aDone.json.account);
    expect(agyAcct).toMatchObject({
      email: "agy-team@example.com",
      projectId: "proj-antigravity-7",
    });
    expect(agyAcct.quota?.windows[0]).toMatchObject({ name: "gemini-2.5-pro", remainingPercent: 75, usedPercent: 25 });

    // 6. Account patch and delete.
    const seatId = hub.store.createProviderAccount({
      providerId: hub.store.getProviderBySlug("claude-team")!.id,
      label: "Second Seat",
      email: "second@example.com",
      accessToken: "second_at_secret",
      refreshToken: "second_rt_secret",
    }).id;
    const patchedAcc = await call(hub, "PATCH", `/api/admin/providers/claude-team/accounts/${seatId}`, {
      key: hub.adminKey,
      body: { label: "Renamed Seat", disabled: true },
    });
    expect(patchedAcc.status).toBe(200);
    expect(patchedAcc.json.account).toMatchObject({ label: "Renamed Seat", disabled: true });

    // 7. Strict secret non-leakage check across every admin & member endpoint!
    const allAdminProviders = await call(hub, "GET", "/api/admin/providers", { key: hub.adminKey });
    const allStats = await call(hub, "GET", "/api/admin/providers/stats?refresh=1", { key: hub.adminKey });
    const singleRefresh = await call(hub, "POST", "/api/admin/providers/claude-team/stats/refresh", { key: hub.adminKey });
    const overview = await call(hub, "GET", "/api/admin/usage/overview?days=30", { key: hub.adminKey });
    expect(allAdminProviders.status).toBe(200);
    expect(allStats.status).toBe(200);
    expect(singleRefresh.status).toBe(200);
    expect(overview.status).toBe(200);
    HubBirdseyeUsageOverviewSchema.parse(overview.json);

    const combined = JSON.stringify({
      pClaude: pClaude.json,
      pAgy: pAgy.json,
      patchedAgy: patchedAgy.json,
      pCompat: pCompat.json,
      patchedCompat: patchedCompat.json,
      memberProviders: memberProviders.json,
      cDone: cDone.json,
      xDone: xDone.json,
      aDone: aDone.json,
      patchedAcc: patchedAcc.json,
      allAdminProviders: allAdminProviders.json,
      allStats: allStats.json,
      singleRefresh: singleRefresh.json,
      overview: overview.json,
    });
    for (const secret of secrets) {
      expect(combined).not.toContain(secret);
    }

    expect((await call(hub, "DELETE", `/api/admin/providers/claude-team/accounts/${seatId}`, { key: hub.adminKey })).status).toBe(200);
    expect((await call(hub, "DELETE", "/api/admin/providers/or-compat", { key: hub.adminKey })).status).toBe(200);
    expect(hub.store.getProviderBySlug("or-compat")).toBeNull();
  });
});

describe("native CLIProxyAPI: /p/:slug/* forwarding across all 4 providers", () => {
  test("Claude, Codex (SSE + buffered JSON + /v1/models), Antigravity (SSE unwrap + fallback + models), OpenAI-compat + usage logging", async () => {
    const seenRequests: { url: string; method: string; headers: Headers; body: string }[] = [];
    let agyGenerateAttempts = 0;

    const fakeFetch = async (req: Request): Promise<Response> => {
      const body = req.method === "GET" || req.method === "HEAD" ? "" : await req.text();
      seenRequests.push({ url: req.url, method: req.method, headers: new Headers(req.headers), body });
      const url = new URL(req.url);

      // Claude Messages SSE + passive rate-limit headers
      if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") {
        expect(url.searchParams.get("beta")).toBe("true");
        expect(req.headers.get("authorization")).toBe("Bearer claude_live_at");
        expect(req.headers.get("x-api-key")).toBeNull();
        expect(req.headers.get("anthropic-beta")).toContain("oauth-2025-04-20");

        const res = sse([
          'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":500,"cache_read_input_tokens":1000,"cache_creation_input_tokens":200,"output_tokens":1}}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"Hello"}}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":150}}\n\n',
        ]);
        const headers = new Headers(res.headers);
        headers.set("anthropic-ratelimit-unified-status", "allowed");
        headers.set("anthropic-ratelimit-unified-5h-utilization", "0.42");
        headers.set("anthropic-ratelimit-unified-5h-reset", "2026-12-26T18:00:00.000Z");
        return new Response(res.body, { status: 200, headers });
      }

      // Claude live /v1/models passthrough
      if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/models") {
        expect(req.headers.get("authorization")).toBe("Bearer claude_live_at");
        return Response.json({ data: [{ id: "claude-opus-5-6", type: "model" }] });
      }

      // Codex live /backend-api/codex/models passthrough (zero hardcoded catalog!)
      if (url.hostname === "chatgpt.com" && url.pathname === "/backend-api/codex/models") {
        expect(req.headers.get("authorization")).toBe("Bearer codex_live_at");
        expect(req.headers.get("chatgpt-account-id")).toBe("acct_codex_9");
        expect(url.searchParams.get("client_version")).toBeTruthy();
        return Response.json({
          models: [
            { slug: "gpt-6.3-astra", title: "GPT-6.3 Astra", prefer_websockets: true },
            { slug: "gpt-5.3-codex", title: "GPT-5.3 Codex" },
          ],
        });
      }

      // Codex Responses SSE (used for both streaming and buffered non-streaming!)
      if (url.hostname === "chatgpt.com" && url.pathname === "/backend-api/codex/responses") {
        expect(req.headers.get("authorization")).toBe("Bearer codex_live_at");
        expect(req.headers.get("chatgpt-account-id")).toBe("acct_codex_9");
        const parsed = JSON.parse(body) as Json;
        expect(parsed.store).toBe(false);
        expect(parsed.stream).toBe(true);
        const res = sse([
          'data: {"type":"response.output_text.delta","delta":"hi"}\n\n',
          'data: {"type":"response.completed","response":{"id":"resp_1","object":"response","status":"completed","model":"gpt-5.3-codex","output":[{"type":"message","content":[{"type":"output_text","text":"hi"}]}],"usage":{"input_tokens":2000,"input_tokens_details":{"cached_tokens":1200},"output_tokens":300,"output_tokens_details":{"reasoning_tokens":100}}}}\n\n',
          "data: [DONE]\n\n",
        ]);
        const headers = new Headers(res.headers);
        headers.set("x-codex-plan-type", "pro");
        headers.set("x-codex-primary-used-percent", "37");
        headers.set("x-codex-primary-window-minutes", "300");
        return new Response(res.body, { status: 200, headers });
      }

      // Antigravity: streamGenerateContent (SSE unwrap), generateContent (primary 503 -> fallback unwrap), fetchAvailableModels
      if (url.pathname === "/v1internal:streamGenerateContent") {
        expect(url.searchParams.get("alt")).toBe("sse");
        const env = JSON.parse(body) as Json;
        expect(env.project).toBe("proj_agy_1");
        if (env.model === "gemini-4-neon") {
          return Response.json({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }, { status: 404 });
        }
        if (env.model === "gemini-4-neon-high") {
          return sse([
            'data: {"response":{"candidates":[{"content":{"parts":[{"text":"neon-high-ok"}]}}],"usageMetadata":{"promptTokenCount":50,"candidatesTokenCount":10}}}\n\n',
          ]);
        }
        expect(env.model).toBe("gemini-2.5-pro");
        expect(env.userAgent).toBe("antigravity");
        return sse([
          'data: {"response":{"candidates":[{"content":{"parts":[{"text":"part1"}]}}],"usageMetadata":{"promptTokenCount":1500,"cachedContentTokenCount":500,"candidatesTokenCount":50}}}\n\n',
          'data: {"response":{"candidates":[{"content":{"parts":[{"text":"part2"}]}}],"usageMetadata":{"promptTokenCount":1500,"cachedContentTokenCount":500,"candidatesTokenCount":120,"thoughtsTokenCount":30}}}\n\n',
        ]);
      }
      if (url.pathname === "/v1internal:generateContent") {
        agyGenerateAttempts += 1;
        if (url.hostname === "daily-cloudcode-pa.googleapis.com") {
          return new Response("backend unavailable", { status: 503 });
        }
        expect(url.hostname).toBe("cloudcode-pa.googleapis.com");
        return Response.json({
          response: {
            candidates: [{ content: { parts: [{ text: "fallback-ok" }] } }],
            usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 40 },
          },
        });
      }
      if (url.pathname === "/v1internal:fetchAvailableModels") {
        return Response.json({
          models: {
            "gemini-2.5-pro": { displayName: "Gemini 2.5 Pro" },
            "gemini-3-flash": { displayName: "Gemini 3 Flash" },
            "gemini-4-neon-high": { displayName: "Gemini 4 Neon (High)" },
          },
        });
      }

      // OpenAI-compatible upstream (verify no /v1/v1 duplication and custom headers)
      if (url.hostname === "compat.example.com" && url.pathname === "/v1/chat/completions") {
        expect(req.headers.get("authorization")).toBe("Bearer sk-compat-key");
        expect(req.headers.get("x-custom-tenant")).toBe("acme");
        return Response.json({
          id: "chatcmpl_1",
          model: "gpt-5.2",
          choices: [{ message: { role: "assistant", content: "pong" } }],
          usage: { prompt_tokens: 1000, completion_tokens: 200 },
        });
      }

      return new Response(`unexpected: ${req.url}`, { status: 404 });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const alice = await createUser(hub, "alice@example.com", { name: "Alice" });

    // Seed providers + accounts directly.
    const claudeProv = hub.store.createProvider({ slug: "claude-team", name: "Claude", type: "claude" });
    const claudeAcc = hub.store.createProviderAccount({
      providerId: claudeProv.id,
      label: "seat-1",
      email: "c@example.com",
      accessToken: "claude_live_at",
      quota: {
        planType: "max",
        windows: [{ name: "7d_opus", label: "7-day (Opus)", usedPercent: 12 }],
        extraUsage: { enabled: true, monthlyLimit: 200 },
        fetchedAt: "2026-12-26T10:00:00.000Z",
        source: "poll",
      },
    });

    const codexProv = hub.store.createProvider({ slug: "codex-main", name: "Codex", type: "codex" });
    const codexAcc = hub.store.createProviderAccount({
      providerId: codexProv.id,
      email: "x@example.com",
      accountId: "acct_codex_9",
      accessToken: "codex_live_at",
    });

    const agyProv = hub.store.createProvider({ slug: "agy", name: "Antigravity", type: "antigravity" });
    const agyAcc = hub.store.createProviderAccount({
      providerId: agyProv.id,
      email: "a@example.com",
      projectId: "proj_agy_1",
      accessToken: "agy_live_at",
    });

    hub.store.createProvider({
      slug: "compat",
      name: "Compat",
      type: "openai_compatible",
      config: { baseUrl: "https://compat.example.com/v1", apiKey: "sk-compat-key", headers: { "X-Custom-Tenant": "acme" } },
    });

    // 1. Claude SSE + passive quota header merge (preserves cached extraUsage & 7d_opus!)
    const cRes = await call(hub, "POST", "/p/claude-team/v1/messages", {
      key: alice.key,
      body: { model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] },
    });
    expect(cRes.status).toBe(200);
    expect(cRes.text).toContain("Hello");
    expect(cRes.headers.get("x-helm-hub-provider")).toBe("claude-team");
    expect(cRes.headers.get("x-helm-hub-upstream")).toBe("native:claude");
    const updatedClaudeAcc = hub.store.getProviderAccount(claudeAcc.id)!;
    expect(updatedClaudeAcc.quota?.windows.find((w) => w.name === "5h")?.usedPercent).toBe(42);
    expect(updatedClaudeAcc.quota?.windows.find((w) => w.name === "7d_opus")?.usedPercent).toBe(12);
    expect(updatedClaudeAcc.quota?.extraUsage?.enabled).toBe(true);

    const cModels = await call(hub, "GET", "/p/claude-team/v1/models", { key: alice.key });
    expect(cModels.status).toBe(200);
    expect((cModels.json.data as Json[]).map((m) => m.id)).toEqual(["claude-opus-5-6"]);

    // 2. Codex LIVE `/v1/models` (adapted OpenAI list) + native `?client_version=` raw passthrough + non-streaming buffered SSE.
    const xModels = await call(hub, "GET", "/p/codex-main/v1/models", { key: alice.key });
    expect(xModels.status).toBe(200);
    expect(xModels.json.object).toBe("list");
    expect((xModels.json.data as Json[]).map((m) => m.id)).toEqual(["gpt-6.3-astra", "gpt-5.3-codex"]);

    const xModelsRaw = await call(hub, "GET", "/p/codex-main/v1/models?client_version=0.165.0", { key: alice.key });
    expect(xModelsRaw.status).toBe(200);
    expect((xModelsRaw.json.models as Json[])[0]).toMatchObject({ slug: "gpt-6.3-astra", prefer_websockets: true });

    const xNonStream = await call(hub, "POST", "/p/codex-main/v1/responses", {
      key: alice.key,
      body: { model: "gpt-5.3-codex", stream: false, input: "hello" },
    });
    expect(xNonStream.status).toBe(200);
    expect(xNonStream.json).toMatchObject({ id: "resp_1", status: "completed", model: "gpt-5.3-codex" });
    expect(hub.store.getProviderAccount(codexAcc.id)?.quota?.windows.find((w) => w.name === "primary")?.usedPercent).toBe(37);

    // 3. Antigravity SSE unwrapping (auth via ?key= query param!) + 503 host fallback + models adaptation.
    const aSse = await call(hub, "POST", `/p/agy/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse&key=${alice.key}`, {
      body: { contents: [{ role: "user", parts: [{ text: "hello" }] }] },
    });
    expect(aSse.status).toBe(200);
    expect(aSse.text).toContain('"text":"part1"');
    expect(aSse.text).not.toContain('"response":');

    const aUnary = await call(hub, "POST", "/p/agy/v1beta/models/gemini-2.5-pro:generateContent", {
      key: alice.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(aUnary.status).toBe(200);
    expect(agyGenerateAttempts).toBe(2);
    expect(aUnary.json.candidates[0].content.parts[0].text).toBe("fallback-ok");

    const aModelsGem = await call(hub, "GET", "/p/agy/v1beta/models", { key: alice.key });
    expect(aModelsGem.status).toBe(200);
    expect((aModelsGem.json.models as Json[]).map((m) => m.name)).toEqual([
      "models/gemini-2.5-pro",
      "models/gemini-3-flash",
      "models/gemini-4-neon-high",
    ]);

    const aModelsOai = await call(hub, "GET", "/p/agy/v1/models", { key: alice.key });
    expect(aModelsOai.status).toBe(200);
    expect((aModelsOai.json.data as Json[]).map((m) => m.id)).toEqual([
      "gemini-2.5-pro",
      "gemini-3-flash",
      "gemini-4-neon-high",
    ]);

    // Antigravity 404 self-heal: `agy` sends `gemini-4-neon` + `thinkingLevel: "HIGH"` -> resolves live to `gemini-4-neon-high`.
    const aNeon = await call(hub, "POST", "/p/agy/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", {
      key: alice.key,
      body: {
        contents: [{ role: "user", parts: [{ text: "hi" }] }],
        generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } },
      },
    });
    expect(aNeon.status).toBe(200);
    expect(aNeon.text).toContain("neon-high-ok");

    // 4. OpenAI-compatible forwarding
    const oRes = await call(hub, "POST", "/p/compat/v1/chat/completions", {
      key: alice.key,
      body: { model: "gpt-5.2", messages: [{ role: "user", content: "ping" }] },
    });
    expect(oRes.status).toBe(200);
    expect(oRes.json.choices[0].message.content).toBe("pong");
    expect(oRes.headers.get("x-helm-hub-upstream")).toBe("native:openai_compatible");

    // 5. Verify usage logs recorded accurate tokens, accountId, provider slug, upstream tag, and USD costs!
    const logs = await call(hub, "GET", "/api/usage/logs?limit=50", { key: hub.adminKey });
    expect(logs.status).toBe(200);
    const rows = logs.json.rows as Json[];
    expect(rows.find((r) => r.provider === "claude-team")).toMatchObject({
      accountId: claudeAcc.id,
      upstream: "native:claude",
      inputTokens: 1700,
      cacheReadTokens: 1000,
      cacheWriteTokens: 200,
      outputTokens: 150,
    });
    expect(rows.find((r) => r.provider === "codex-main")).toMatchObject({
      accountId: codexAcc.id,
      upstream: "native:codex",
      model: "gpt-5.3-codex",
      inputTokens: 2000,
      cacheReadTokens: 1200,
      outputTokens: 300,
      reasoningTokens: 100,
    });
    const agySseLog = rows.find((r) => r.provider === "agy" && r.inputTokens === 1500);
    expect(agySseLog).toMatchObject({
      accountId: agyAcc.id,
      upstream: "native:antigravity",
      model: "gemini-2.5-pro",
      cacheReadTokens: 500,
      outputTokens: 150,
      reasoningTokens: 30,
    });
    expect(rows.find((r) => r.provider === "compat")).toMatchObject({
      upstream: "native:openai_compatible",
      model: "gpt-5.2",
      inputTokens: 1000,
      outputTokens: 200,
    });

    // Analytics totals.cliProxyCostUsd includes all native:* upstreams (not $0).
    const analytics = await call(hub, "GET", "/api/usage/analytics", { key: hub.adminKey });
    expect(analytics.status).toBe(200);
    expect(analytics.json.totals.cliProxyCostUsd).toBeGreaterThan(0);
    expect(analytics.json.totals.cliProxyCostUsd).toBeCloseTo(analytics.json.totals.estimatedCostUsd, 6);
    expect(seenRequests.length).toBeGreaterThanOrEqual(6);
  });
});

describe("native CLIProxyAPI: singleflight refresh, 401 retry, and multi-account 429 failover", () => {
  test("proactive concurrent refresh executes ONCE; 401 refreshes & retries; 429 fails over to backup account", async () => {
    let refreshCalls = 0;
    let firstAcct401Fired = false;

    const fakeFetch = async (req: Request): Promise<Response> => {
      const url = new URL(req.url);

      if (url.hostname === "platform.claude.com" && url.pathname === "/v1/oauth/token") {
        refreshCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        const body = JSON.parse(await req.text()) as Json;
        return Response.json({
          access_token: `at_refreshed_${refreshCalls}`,
          refresh_token: `rt_rotated_${refreshCalls}`,
          expires_in: 3600,
          token_type: "Bearer",
          echoedRefresh: body.refresh_token,
        });
      }

      if (url.hostname === "api.anthropic.com" && url.pathname === "/v1/messages") {
        const auth = req.headers.get("authorization");
        if (auth === "Bearer at_stale_401" && !firstAcct401Fired) {
          firstAcct401Fired = true;
          return Response.json({ error: { type: "authentication_error" } }, { status: 401 });
        }
        if (auth === "Bearer at_rate_limited") {
          return new Response(JSON.stringify({ error: { type: "rate_limit_error" } }), {
            status: 429,
            headers: { "content-type": "application/json", "retry-after": "120" },
          });
        }
        return Response.json({
          id: "msg_ok",
          model: "claude-sonnet-4-6",
          usedAuth: auth,
          usage: { input_tokens: 100, output_tokens: 20 },
        });
      }

      return new Response("not found", { status: 404 });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const dev = await createUser(hub, "dev@example.com");
    const prov = hub.store.createProvider({ slug: "claude", name: "Claude", type: "claude" });

    // 1. Expiring account hit by 3 concurrent requests -> singleflight refreshes EXACTLY ONCE!
    const expiring = hub.store.createProviderAccount({
      providerId: prov.id,
      label: "expiring",
      email: "exp@example.com",
      accessToken: "at_old",
      refreshToken: "rt_single_use",
      expiresAt: new Date(Date.now() + 30_000).toISOString(), // within 5m skew
    });

    const concurrent = await Promise.all([
      call(hub, "POST", "/p/claude/v1/messages", { key: dev.key, body: { model: "claude-sonnet-4-6", messages: [] } }),
      call(hub, "POST", "/p/claude/v1/messages", { key: dev.key, body: { model: "claude-sonnet-4-6", messages: [] } }),
      call(hub, "POST", "/p/claude/v1/messages", { key: dev.key, body: { model: "claude-sonnet-4-6", messages: [] } }),
    ]);
    expect(concurrent.every((r) => r.status === 200)).toBe(true);
    expect(refreshCalls).toBe(1);
    expect(hub.store.getProviderAccount(expiring.id)).toMatchObject({
      accessToken: "at_refreshed_1",
      refreshToken: "rt_rotated_1",
    });

    // 2. 401 retry: token not yet expired by timestamp, upstream rejects 401 -> refreshes & retries once!
    hub.store.updateProviderAccountTokens(expiring.id, {
      accessToken: "at_stale_401",
      refreshToken: "rt_before_401",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const r401 = await call(hub, "POST", "/p/claude/v1/messages", {
      key: dev.key,
      body: { model: "claude-sonnet-4-6", messages: [] },
    });
    expect(r401.status).toBe(200);
    expect(r401.json.usedAuth).toBe("Bearer at_refreshed_2");
    expect(refreshCalls).toBe(2);

    // 3. Multi-account 429 failover: seat-1 returns 429 (cooldown 120s), seamlessly fails over to seat-2!
    hub.store.deleteProviderAccount(expiring.id);
    const seat1 = hub.store.createProviderAccount({
      providerId: prov.id,
      label: "seat-1",
      email: "s1@example.com",
      accessToken: "at_rate_limited",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    const seat2 = hub.store.createProviderAccount({
      providerId: prov.id,
      label: "seat-2",
      email: "s2@example.com",
      accessToken: "at_backup_ok",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
    // Make seat-1 older / higher priority in LRU ordering (mark seat-2 used earlier so seat-1 is tried first).
    hub.store.markProviderAccountUsed(seat2.id, "2026-12-26T10:00:00.000Z");

    const failover = await call(hub, "POST", "/p/claude/v1/messages", {
      key: dev.key,
      body: { model: "claude-sonnet-4-6", messages: [] },
    });
    expect(failover.status).toBe(200);
    expect(failover.json.usedAuth).toBe("Bearer at_backup_ok");

    const seat1After = hub.store.getProviderAccount(seat1.id)!;
    expect(seat1After.lastError).toContain("429");
    expect(seat1After.cooldownUntil).not.toBeNull();
    expect(Date.parse(seat1After.cooldownUntil!) - Date.now()).toBeGreaterThan(100_000);
  });
});

describe("rolling 5h & weekly USD budget enforcement across /p/:slug/* and /proxy/llm/*", () => {
  test("blocks at 429 with Retry-After + x-helm-ratelimit-* headers on both native and legacy LLM proxy routes", async () => {
    let upstreamCalls = 0;
    const fakeFetch = async (req: Request): Promise<Response> => {
      upstreamCalls += 1;
      const url = new URL(req.url);
      if (url.pathname === "/v1/messages") {
        // 10_000 input ($0.03) + 2_000 output ($0.03) = $0.06 on claude-sonnet-4-6
        return Response.json({
          id: "msg_1",
          model: "claude-sonnet-4-6",
          usage: { input_tokens: 10_000, output_tokens: 2_000 },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const hub = makeHub({
      fetch: fakeFetch,
      upstreamKeys: { anthropic: "sk-direct-anthropic" },
      upstreamBases: { anthropic: "http://anthropic.fake" },
    });
    const prov = hub.store.createProvider({ slug: "claude-team", name: "Claude", type: "claude" });
    hub.store.createProviderAccount({
      providerId: prov.id,
      email: "c@example.com",
      accessToken: "at_ok",
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });

    const user = await createUser(hub, "budgeted@example.com", {
      name: "Budgeted",
      limit5hUsd: 0.05,
      limitWeeklyUsd: 1.0,
    });
    const zeroUser = await createUser(hub, "zero@example.com", { name: "Zero Usage", limit5hUsd: 10, limitWeeklyUsd: 50 });
    expect(zeroUser.userId.startsWith("usr_")).toBe(true);

    // 1. First request succeeds ($0.00 < $0.05) and logs $0.06 spend; non-blocking budget headers present.
    const first = await call(hub, "POST", "/p/claude-team/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", messages: [] },
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("x-helm-budget-5h-used")).toBe("0");
    expect(first.headers.get("x-helm-budget-5h-limit")).toBe("0.05");
    expect(first.headers.get("x-helm-budget-7d-limit")).toBe("1");
    expect(upstreamCalls).toBe(1);

    // 2. Second request on `/p/claude-team/*` is blocked BEFORE touching upstream!
    const blockedNative = await call(hub, "POST", "/p/claude-team/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", messages: [] },
    });
    expect(blockedNative.status).toBe(429);
    expect(upstreamCalls).toBe(1);
    expect(blockedNative.headers.get("x-helm-ratelimit-window")).toBe("5h");
    expect(blockedNative.headers.get("x-helm-ratelimit-reset")).toBeTruthy();
    expect(Number(blockedNative.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(blockedNative.json.error).toMatchObject({
      type: "hub_rate_limit_exceeded",
      window: "5h",
      limitUsd: 0.05,
    });
    expect(blockedNative.json.error.spentUsd).toBeCloseTo(0.06, 6);

    // 3. Same user calling legacy `/proxy/llm/anthropic/*` is ALSO blocked by the same 5h rolling USD budget!
    const blockedLegacy = await call(hub, "POST", "/proxy/llm/anthropic/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", messages: [] },
    });
    expect(blockedLegacy.status).toBe(429);
    expect(upstreamCalls).toBe(1);
    expect(blockedLegacy.headers.get("x-helm-ratelimit-window")).toBe("5h");
    expect(blockedLegacy.json.error.type).toBe("hub_rate_limit_exceeded");

    // 4. Raise 5h limit above spend, tighten weekly limit below spend -> blocked on "7d"!
    const patched = await call(hub, "PATCH", `/api/admin/users/${user.userId}`, {
      key: hub.adminKey,
      body: { limit5hUsd: 5.0, limitWeeklyUsd: 0.05 },
    });
    expect(patched.status).toBe(200);
    expect(patched.json.user).toMatchObject({ limit5hUsd: 5.0, limitWeeklyUsd: 0.05 });

    const blockedWeekly = await call(hub, "POST", "/p/claude-team/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", messages: [] },
    });
    expect(blockedWeekly.status).toBe(429);
    expect(blockedWeekly.headers.get("x-helm-ratelimit-window")).toBe("7d");
    expect(blockedWeekly.json.error.window).toBe("7d");

    // 5. `/api/me` exposes live budget status cleanly.
    const me = await call(hub, "GET", "/api/me", { key: user.key });
    expect(me.status).toBe(200);
    HubIdentitySchema.parse(me.json);
    expect(HubUserBudgetStatusSchema.parse(me.json.limits).windowWeekly).toMatchObject({
      spentUsd: 0.06,
      limitUsd: 0.05,
      remainingUsd: 0,
    });
    expect(me.json.limits.window5h.limitUsd).toBe(5.0);

    // 6. `/api/admin/usage/overview` returns all users (including 0-usage user) and live budgets!
    const overview = await call(hub, "GET", "/api/admin/usage/overview?days=30", { key: hub.adminKey });
    expect(overview.status).toBe(200);
    const parsedOverview = HubBirdseyeUsageOverviewSchema.parse(overview.json);
    expect(parsedOverview.users.map((u) => u.userName)).toEqual(["Budgeted", "Zero Usage"]);
    expect(parsedOverview.totals.spent5hUsd).toBeCloseTo(0.06, 6);
  });

  test("GET /api/admin/providers/stats gracefully records per-account poll error without failing the whole endpoint", async () => {
    const fakeFetch = async (req: Request): Promise<Response> => {
      if (req.headers.get("authorization") === "Bearer good_at") {
        return Response.json({ five_hour: { utilization: 10, resets_at: "2026-12-26T20:00:00.000Z" } });
      }
      return new Response("upstream exploded", { status: 500 });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const prov = hub.store.createProvider({ slug: "claude", name: "Claude", type: "claude" });
    hub.store.createProviderAccount({ providerId: prov.id, label: "good", email: "good@example.com", accessToken: "good_at" });
    hub.store.createProviderAccount({ providerId: prov.id, label: "broken", email: "broken@example.com", accessToken: "broken_at" });

    const stats = await call(hub, "GET", "/api/admin/providers/stats?refresh=1", { key: hub.adminKey });
    expect(stats.status).toBe(200);
    const accounts = stats.json.items[0].accounts as Json[];
    expect(accounts.find((a) => a.label === "good")?.quota.windows[0].usedPercent).toBe(10);
    expect(accounts.find((a) => a.label === "broken")?.quota.error).toContain("HTTP 500");
  });

  test("access control, error statuses (403/404/503), and manual account token refresh", async () => {
    const fakeFetch = async (req: Request): Promise<Response> => {
      if (new URL(req.url).pathname === "/v1/oauth/token") {
        return Response.json({
          access_token: "at_manual_refreshed_secret",
          refresh_token: "rt_manual_rotated_secret",
          expires_in: 7200,
        });
      }
      return new Response("not found", { status: 404 });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const restricted = await createUser(hub, "restricted@example.com", { allowedProviders: ["p:only-this"] });
    const pEnabled = hub.store.createProvider({ slug: "only-this", name: "Allowed", type: "claude" });
    hub.store.createProvider({ slug: "forbidden", name: "Forbidden", type: "claude" });
    hub.store.createProvider({ slug: "disabled-one", name: "Disabled", type: "claude", enabled: false });

    // Unknown slug -> 404
    expect((await call(hub, "POST", "/p/does-not-exist/v1/messages", { key: restricted.key, body: {} })).status).toBe(404);
    // Disabled provider -> 503
    expect((await call(hub, "POST", "/p/disabled-one/v1/messages", { key: restricted.key, body: {} })).status).toBe(503);
    // Bootstrap admin key has no user identity -> 403
    expect((await call(hub, "POST", "/p/only-this/v1/messages", { key: hub.adminKey, body: {} })).status).toBe(403);
    // Disallowed provider -> 403
    expect((await call(hub, "POST", "/p/forbidden/v1/messages", { key: restricted.key, body: {} })).status).toBe(403);
    // Allowed provider with no active accounts -> 503
    expect((await call(hub, "POST", "/p/only-this/v1/messages", { key: restricted.key, body: {} })).status).toBe(503);

    // Manual token refresh endpoint rotates tokens and never exposes raw secrets in JSON response.
    const acc = hub.store.createProviderAccount({
      providerId: pEnabled.id,
      email: "seat@example.com",
      accessToken: "at_before",
      refreshToken: "rt_before",
    });
    const refreshed = await call(hub, "POST", `/api/admin/providers/only-this/accounts/${acc.id}/refresh`, {
      key: hub.adminKey,
    });
    expect(refreshed.status).toBe(200);
    expect(refreshed.text).not.toContain("at_manual_refreshed_secret");
    expect(refreshed.text).not.toContain("rt_manual_rotated_secret");
    expect(hub.store.getProviderAccount(acc.id)).toMatchObject({
      accessToken: "at_manual_refreshed_secret",
      refreshToken: "rt_manual_rotated_secret",
    });
  });
});
