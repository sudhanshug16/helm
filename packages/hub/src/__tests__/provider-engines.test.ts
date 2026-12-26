import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  ANTIGRAVITY_AUTHORIZE_URL,
  ANTIGRAVITY_BASE_URL,
  ANTIGRAVITY_BUSINESS_SCOPES,
  ANTIGRAVITY_CALLBACK_PATH,
  ANTIGRAVITY_CALLBACK_PORT,
  ANTIGRAVITY_CLIENTS,
  ANTIGRAVITY_CONSUMER_SCOPES,
  ANTIGRAVITY_ENV_VARS,
  ANTIGRAVITY_REDIRECT_URI,
  ANTIGRAVITY_TOKEN_URL,
  ANTIGRAVITY_UNIFIED_AUTHORIZE_SCOPE,
  ANTIGRAVITY_USER_AGENT,
  ANTIGRAVITY_USERINFO_URL,
  CLAUDE_ANTHROPIC_VERSION,
  CLAUDE_AUTHORIZE_SCOPE,
  CLAUDE_AUTHORIZE_URL,
  CLAUDE_CALLBACK_PORT,
  CLAUDE_CLIENT_ID,
  CLAUDE_CODE_SYSTEM_PROMPT,
  CLAUDE_DEFAULT_USER_AGENT,
  CLAUDE_PROFILE_URL,
  CLAUDE_REDIRECT_URI,
  CLAUDE_REFRESH_SCOPE,
  CLAUDE_TOKEN_URL,
  CLAUDE_TOKEN_USER_AGENT,
  CLAUDE_USAGE_URL,
  CODEX_AUTHORIZE_SCOPE,
  CODEX_AUTHORIZE_URL,
  CODEX_CALLBACK_PATH,
  CODEX_CALLBACK_PORT,
  CODEX_CLIENT_ID,
  CODEX_DEFAULT_CLIENT_VERSION,
  CODEX_DEFAULT_MODELS,
  CODEX_DEFAULT_ORIGINATOR,
  CODEX_MODELS_URL,
  CODEX_REDIRECT_URI,
  CODEX_REFRESH_SCOPE,
  CODEX_TOKEN_URL,
  CODEX_UPSTREAM_URL,
  CODEX_USAGE_URL,
  ProviderHttpError,
  SingleflightRefreshLock,
  adaptAntigravityModelsResponse,
  adaptCodexModelsResponse,
  base64UrlEncode,
  bufferCodexSseResponse,
  buildAntigravityForwardRequest,
  buildClaudeForwardRequest,
  buildCodexForwardRequest,
  buildCodexModelsResponse,
  buildOpenAiCompatForwardRequest,
  createAntigravitySseUnwrapStream,
  discoverAntigravityProject,
  exchangeAntigravityOAuth,
  exchangeClaudeOAuth,
  exchangeCodexOAuth,
  extractAntigravityThinkingLevel,
  fetchAntigravityUsageStats,
  fetchClaudeUsageStats,
  fetchCodexUsageStats,
  generatePkcePair,
  generateState,
  isProviderType,
  isSubscriptionProvider,
  isTokenExpiringSoon,
  joinOpenAiCompatUrl,
  normalizeCodexRequestBody,
  parseAntigravityActionModel,
  parseCallbackInput,
  parseClaudeRateLimitHeaders,
  parseCodexIdTokenJwt,
  parseCodexRateLimitHeaders,
  providerProtocol,
  refreshAntigravityToken,
  refreshClaudeToken,
  refreshCodexToken,
  resolveAntigravityModelCandidate,
  resolveAntigravityOAuthClient,
  startAntigravityOAuth,
  startClaudeOAuth,
  startCodexOAuth,
  unwrapAntigravityJsonBody,
  validateOAuthState,
  type FetchLike,
} from "../providers";

function makeJwt(payload: Record<string, unknown>): string {
  const header = base64UrlEncode(Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const body = base64UrlEncode(Buffer.from(JSON.stringify(payload)));
  return `${header}.${body}.signature`;
}

function makeChunkedStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

async function readStreamText(stream: ReadableStream<Uint8Array>): Promise<string> {
  return await new Response(stream).text();
}

// ---------------------------------------------------------------------------
// 1. Shared types, PKCE, callback parsing, singleflight lock, index helpers
// ---------------------------------------------------------------------------

describe("providers/types and index helpers", () => {
  it("generates RFC 7636 PKCE S256 pairs and 32-byte base64url state", () => {
    const pkce = generatePkcePair(96);
    expect(pkce.codeChallengeMethod).toBe("S256");
    expect(pkce.codeVerifier.length).toBe(128);
    expect(pkce.codeVerifier).not.toMatch(/[+/=]/);
    const expectedChallenge = base64UrlEncode(createHash("sha256").update(pkce.codeVerifier).digest());
    expect(pkce.codeChallenge).toBe(expectedChallenge);

    const state = generateState(32);
    expect(state.length).toBe(43);
    expect(state).not.toMatch(/[+/=]/);
  });

  it("parses callback inputs from redirect URLs, code#state pastes, query strings, and objects", () => {
    expect(parseCallbackInput("http://localhost:54545/callback?code=abc123&state=st_1")).toEqual({
      code: "abc123",
      state: "st_1",
      error: undefined,
      errorDescription: undefined,
    });

    expect(parseCallbackInput("my_code#my_state")).toEqual({
      code: "my_code",
      state: "my_state",
    });

    expect(parseCallbackInput({ code: "code_from_paste#st_paste" })).toEqual({
      code: "code_from_paste",
      state: "st_paste",
      error: undefined,
      errorDescription: undefined,
    });

    expect(parseCallbackInput({ callbackUrl: "http://localhost:1455/auth/callback?code=c2&state=s2" })).toEqual({
      code: "c2",
      state: "s2",
      error: undefined,
      errorDescription: undefined,
    });

    expect(parseCallbackInput({ code: "plain_code", state: "plain_state" })).toEqual({
      code: "plain_code",
      state: "plain_state",
      error: undefined,
      errorDescription: undefined,
    });

    expect(parseCallbackInput("?code=qcode&state=qstate")).toEqual({
      code: "qcode",
      state: "qstate",
      error: undefined,
      errorDescription: undefined,
    });

    const errParsed = parseCallbackInput("http://localhost:54545/callback?error=access_denied&error_description=denied");
    expect(errParsed.error).toBe("access_denied");
    expect(errParsed.errorDescription).toBe("denied");
    expect(errParsed.code).toBe("");

    expect(() => parseCallbackInput("")).toThrow();
    expect(() => parseCallbackInput("http://localhost:54545/callback")).toThrow();

    // Conflicting state values across callbackUrl / code#state / explicit state must throw.
    expect(() =>
      parseCallbackInput({
        callbackUrl: "http://localhost:54545/callback?code=abc&state=url_state",
        state: "different_state",
      }),
    ).toThrow(/state mismatch|conflicting/i);
    expect(() =>
      parseCallbackInput({
        code: "abc#hash_state",
        state: "different_state",
      }),
    ).toThrow(/state mismatch|conflicting/i);
    expect(() =>
      parseCallbackInput({
        callbackUrl: "http://localhost:54545/callback?code=abc&state=url_state",
        code: "abc#different_state",
      }),
    ).toThrow(/state mismatch|conflicting/i);
    expect(() =>
      parseCallbackInput("http://localhost:54545/callback?code=abc%23hash_state&state=different_state"),
    ).toThrow(/state mismatch|conflicting/i);

    // Matching redundant state across callbackUrl and input.state succeeds.
    expect(
      parseCallbackInput({
        callbackUrl: "http://localhost:54545/callback?code=abc&state=same_state",
        state: "same_state",
      }),
    ).toEqual({
      code: "abc",
      state: "same_state",
      error: undefined,
      errorDescription: undefined,
    });
  });

  it("validateOAuthState fails closed on missing or mismatched state", () => {
    expect(() => validateOAuthState({ code: "c1" }, "expected_state")).toThrow(/missing oauth state/i);
    expect(() => validateOAuthState({ code: "c1", state: "" }, "expected_state")).toThrow(/missing oauth state/i);
    expect(() => validateOAuthState({ code: "c1", state: "wrong" }, "expected_state")).toThrow(/state mismatch/i);
    expect(() => validateOAuthState({ code: "c1", state: "expected_state" }, "expected_state")).not.toThrow();
    expect(() =>
      validateOAuthState({ code: "", error: "access_denied", errorDescription: "user cancelled" }, "expected_state"),
    ).toThrow(/access_denied/);
  });

  it("SingleflightRefreshLock deduplicates concurrent refreshes per account and releases after settle", async () => {
    const lock = new SingleflightRefreshLock();
    let callsA = 0;
    let callsB = 0;

    let releaseA!: (val: string) => void;
    const gateA = new Promise<string>((r) => {
      releaseA = r;
    });

    const p1 = lock.run("acct-a", async () => {
      callsA += 1;
      return await gateA;
    });
    const p2 = lock.run("acct-a", async () => {
      callsA += 1;
      return "should-not-run";
    });
    const p3 = lock.run("acct-b", async () => {
      callsB += 1;
      return "token-b";
    });

    expect(lock.isInflight("acct-a")).toBe(true);
    expect(lock.size).toBe(2);

    releaseA("rotated-token-a");
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toBe("rotated-token-a");
    expect(r2).toBe("rotated-token-a");
    expect(r3).toBe("token-b");
    expect(callsA).toBe(1);
    expect(callsB).toBe(1);
    expect(lock.isInflight("acct-a")).toBe(false);
    expect(lock.size).toBe(0);

    // Failed call cleans up lock so subsequent call can execute.
    await expect(
      lock.run("acct-a", async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(lock.isInflight("acct-a")).toBe(false);

    const next = await lock.run("acct-a", async () => {
      callsA += 1;
      return "second-refresh";
    });
    expect(next).toBe("second-refresh");
    expect(callsA).toBe(2);
  });

  it("maps provider protocols, subscription flags, and token expiry skew", () => {
    expect(isProviderType("claude")).toBe(true);
    expect(isProviderType("unknown")).toBe(false);

    expect(providerProtocol("claude")).toBe("anthropic");
    expect(providerProtocol("codex")).toBe("openai-responses");
    expect(providerProtocol("antigravity")).toBe("gemini");
    expect(providerProtocol("openai_compatible")).toBe("openai");

    expect(isSubscriptionProvider("claude")).toBe(true);
    expect(isSubscriptionProvider("codex")).toBe(true);
    expect(isSubscriptionProvider("antigravity")).toBe(true);
    expect(isSubscriptionProvider("openai_compatible")).toBe(false);

    const now = Date.parse("2026-12-26T10:00:00.000Z");
    expect(isTokenExpiringSoon(null, 300_000, now)).toBe(false);
    expect(isTokenExpiringSoon("2026-12-26T10:04:00.000Z", 300_000, now)).toBe(true);
    expect(isTokenExpiringSoon("2026-12-26T10:05:00.000Z", 300_000, now)).toBe(true);
    expect(isTokenExpiringSoon("2026-12-26T10:06:00.000Z", 300_000, now)).toBe(false);
    expect(isTokenExpiringSoon("2026-12-26T09:59:00.000Z", 0, now)).toBe(true);

    // Compile-time verify FetchLike accepts both global fetch and single-Request HubContext.fetch.
    const fromGlobal: FetchLike = fetch;
    const fromReqOnly: FetchLike = async (_req: Request) => new Response("ok");
    expect(typeof fromGlobal).toBe("function");
    expect(typeof fromReqOnly).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// 2. Claude Engine
// ---------------------------------------------------------------------------

describe("providers/claude", () => {
  it("builds Claude OAuth start spec with exact URL params and 96-byte PKCE verifier", () => {
    const spec = startClaudeOAuth();
    expect(spec.providerType).toBe("claude");
    expect(spec.redirectUri).toBe(CLAUDE_REDIRECT_URI);
    expect(spec.callbackPort).toBe(CLAUDE_CALLBACK_PORT);
    expect(spec.callbackPath).toBe("/callback");
    expect(spec.codeVerifier.length).toBe(128);
    expect(spec.state.length).toBe(43);

    const url = new URL(spec.authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe(CLAUDE_AUTHORIZE_URL);
    expect(url.searchParams.get("code")).toBe("true");
    expect(url.searchParams.get("client_id")).toBe(CLAUDE_CLIENT_ID);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("redirect_uri")).toBe(CLAUDE_REDIRECT_URI);
    expect(url.searchParams.get("scope")).toBe(CLAUDE_AUTHORIZE_SCOPE);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe(spec.state);
    expect(url.searchParams.get("code_challenge")).toBe(
      base64UrlEncode(createHash("sha256").update(spec.codeVerifier).digest()),
    );
  });

  it("exchanges code#state via JSON POST preserving field order and enriches from advisory /api/oauth/profile", async () => {
    const session = startClaudeOAuth({ state: "st_claude", codeVerifier: "v".repeat(64) });
    const seen: Request[] = [];
    let rawBodySent = "";

    const mockFetch: FetchLike = async (req) => {
      seen.push(req);
      if (req.url === CLAUDE_TOKEN_URL) {
        rawBodySent = await req.text();
        return Response.json({
          access_token: "sk-ant-oat01-access",
          refresh_token: "sk-ant-ort01-refresh",
          token_type: "Bearer",
          expires_in: 3600,
          account: { uuid: "acc-uuid-1" },
        });
      }
      if (req.url === CLAUDE_PROFILE_URL) {
        return Response.json({
          account: { uuid: "acc-uuid-1", email: "alice@example.com" },
          organization: {
            uuid: "org-uuid-1",
            name: "Acme",
            organization_type: "claude_max",
            rate_limit_tier: "default_claude_max_20x",
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const nowMs = Date.parse("2026-12-26T10:00:00.000Z");
    const tokens = await exchangeClaudeOAuth("auth_code_99#st_claude", session, mockFetch, { nowMs });

    expect(seen.length).toBe(2);
    expect(seen[0]!.headers.get("content-type")).toBe("application/json");
    expect(seen[0]!.headers.get("user-agent")).toBe(CLAUDE_TOKEN_USER_AGENT);
    expect(seen[0]!.headers.get("accept")).toBe("application/json, text/plain, */*");

    // Verify exact JSON field order required by Anthropic token endpoint.
    expect(Object.keys(JSON.parse(rawBodySent))).toEqual([
      "grant_type",
      "code",
      "redirect_uri",
      "client_id",
      "code_verifier",
      "state",
    ]);
    expect(JSON.parse(rawBodySent)).toEqual({
      grant_type: "authorization_code",
      code: "auth_code_99",
      redirect_uri: CLAUDE_REDIRECT_URI,
      client_id: CLAUDE_CLIENT_ID,
      code_verifier: session.codeVerifier,
      state: "st_claude",
    });

    expect(tokens.accessToken).toBe("sk-ant-oat01-access");
    expect(tokens.refreshToken).toBe("sk-ant-ort01-refresh");
    expect(tokens.expiresAt).toBe("2026-12-26T11:00:00.000Z");
    expect(tokens.email).toBe("alice@example.com");
    expect(tokens.accountId).toBe("acc-uuid-1");
    expect(tokens.planType).toBe("default_claude_max_20x");
    expect(tokens.metadata?.organizationName).toBe("Acme");

    // Missing or mismatched state must throw (never fail open).
    await expect(exchangeClaudeOAuth("auth_code_99#wrong_state", session, mockFetch)).rejects.toThrow("state mismatch");
    await expect(exchangeClaudeOAuth("auth_code_99", session, mockFetch)).rejects.toThrow(/missing oauth state/i);
    await expect(
      exchangeClaudeOAuth("http://localhost:54545/callback?code=auth_code_99", session, mockFetch),
    ).rejects.toThrow(/missing oauth state/i);
  });

  it("refreshes Claude rotating token via JSON POST with refresh scopes", async () => {
    let sentBody = "";
    let sentUa = "";
    const mockFetch: FetchLike = async (req) => {
      sentUa = req.headers.get("user-agent") ?? "";
      sentBody = await req.text();
      return Response.json({
        access_token: "sk-ant-oat01-new",
        refresh_token: "sk-ant-ort01-rotated",
        expires_in: 7200,
      });
    };

    const nowMs = Date.parse("2026-12-26T10:00:00.000Z");
    const refreshed = await refreshClaudeToken("sk-ant-ort01-old", mockFetch, nowMs);

    expect(sentUa).toBe(CLAUDE_TOKEN_USER_AGENT);
    expect(JSON.parse(sentBody)).toEqual({
      client_id: CLAUDE_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: "sk-ant-ort01-old",
      scope: CLAUDE_REFRESH_SCOPE,
    });
    expect(refreshed.accessToken).toBe("sk-ant-oat01-new");
    expect(refreshed.refreshToken).toBe("sk-ant-ort01-rotated");
    expect(refreshed.expiresAt).toBe("2026-12-26T12:00:00.000Z");
  });

  it("builds Claude upstream requests: preserves native Claude Code intact and cloaks non-CC callers", () => {
    // 1. Native Claude Code caller: body byte-for-byte intact, UA + custom betas preserved + oauth beta ensured.
    const nativeBody = new TextEncoder().encode(
      JSON.stringify({
        model: "claude-sonnet-4-6",
        system: [{ type: "text", text: "x-anthropic-billing-header: cc_version=2.1.354;" }],
        messages: [{ role: "user", content: "hi" }],
      }),
    );
    const nativePlan = buildClaudeForwardRequest({
      path: "/v1/messages",
      search: "?foo=bar",
      method: "POST",
      incomingHeaders: {
        "x-api-key": "hk_client_key",
        "user-agent": "claude-cli/2.1.400 (external, cli)",
        "anthropic-beta": "claude-code-20250219,custom-beta-1",
        "anthropic-version": "2023-06-01",
        "x-claude-code-session-id": "sess-123",
      },
      bodyBytes: nativeBody,
      accessToken: "oauth-token-1",
    });

    expect(nativePlan.url).toBe("https://api.anthropic.com/v1/messages?foo=bar&beta=true");
    expect(nativePlan.headers.get("authorization")).toBe("Bearer oauth-token-1");
    expect(nativePlan.headers.get("x-api-key")).toBeNull();
    expect(nativePlan.headers.get("user-agent")).toBe("claude-cli/2.1.400 (external, cli)");
    expect(nativePlan.headers.get("anthropic-beta")).toBe("claude-code-20250219,custom-beta-1,oauth-2025-04-20");
    expect(nativePlan.headers.get("x-app")).toBe("cli");
    expect(nativePlan.headers.get("anthropic-dangerous-direct-browser-access")).toBe("true");
    expect(nativePlan.headers.get("x-claude-code-session-id")).toBe("sess-123");
    expect(nativePlan.body).toBe(nativeBody);

    // 2. Non-CC caller: baseline betas, default CLI UA, minimal Claude Code system block injected.
    const sdkPlan = buildClaudeForwardRequest({
      path: "/v1/messages",
      method: "POST",
      incomingHeaders: {
        authorization: "Bearer hk_client_key",
        "user-agent": "Anthropic/JS 0.42.0",
      },
      bodyBytes: JSON.stringify({
        model: "claude-opus-4-6",
        system: "Be concise.",
        messages: [{ role: "user", content: "hello" }],
      }),
      accessToken: "oauth-token-2",
      sessionId: "fixed-session-id",
    });

    expect(sdkPlan.url).toBe("https://api.anthropic.com/v1/messages?beta=true");
    expect(sdkPlan.headers.get("authorization")).toBe("Bearer oauth-token-2");
    expect(sdkPlan.headers.get("anthropic-version")).toBe(CLAUDE_ANTHROPIC_VERSION);
    expect(sdkPlan.headers.get("user-agent")).toBe(CLAUDE_DEFAULT_USER_AGENT);
    expect(sdkPlan.headers.get("x-stainless-lang")).toBe("js");
    expect(sdkPlan.headers.get("x-stainless-runtime")).toBe("node");
    expect(sdkPlan.headers.get("x-claude-code-session-id")).toBe("fixed-session-id");
    const betas = (sdkPlan.headers.get("anthropic-beta") ?? "").split(",");
    expect(betas).toContain("oauth-2025-04-20");
    expect(betas).toContain("claude-code-20250219");

    const parsedBody = JSON.parse(sdkPlan.body as string);
    expect(parsedBody.system).toEqual([
      { type: "text", text: CLAUDE_CODE_SYSTEM_PROMPT },
      { type: "text", text: "Be concise." },
    ]);

    // 3. count_tokens gets beta=true without mutating body.
    const countPlan = buildClaudeForwardRequest({
      path: "/v1/messages/count_tokens",
      method: "POST",
      bodyBytes: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
      accessToken: "oauth-token-2",
    });
    expect(countPlan.url).toBe("https://api.anthropic.com/v1/messages/count_tokens?beta=true");
    expect(JSON.parse(countPlan.body as string).system).toBeUndefined();

    // 4. Non-CC caller with missing system, array system, or existing CC system block.
    const missingSys = buildClaudeForwardRequest({
      path: "/v1/messages",
      method: "POST",
      bodyBytes: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
      accessToken: "tok",
    });
    expect(JSON.parse(missingSys.body as string).system).toEqual([{ type: "text", text: CLAUDE_CODE_SYSTEM_PROMPT }]);

    const arraySys = buildClaudeForwardRequest({
      path: "/v1/messages",
      method: "POST",
      bodyBytes: JSON.stringify({
        model: "claude-sonnet-4-6",
        system: [{ type: "text", text: "Custom rule" }],
        messages: [],
      }),
      accessToken: "tok",
    });
    expect(JSON.parse(arraySys.body as string).system).toEqual([
      { type: "text", text: CLAUDE_CODE_SYSTEM_PROMPT },
      { type: "text", text: "Custom rule" },
    ]);

    const alreadyCc = buildClaudeForwardRequest({
      path: "/v1/messages",
      method: "POST",
      bodyBytes: JSON.stringify({
        model: "claude-sonnet-4-6",
        system: [{ type: "text", text: CLAUDE_CODE_SYSTEM_PROMPT }],
        messages: [],
      }),
      accessToken: "tok",
    });
    expect(JSON.parse(alreadyCc.body as string).system).toHaveLength(1);
  });

  it("parses passive Claude rate-limit headers and polls /api/oauth/usage", async () => {
    expect(parseClaudeRateLimitHeaders(new Headers({ "content-type": "application/json" }))).toBeNull();

    const now = new Date("2026-12-26T10:00:00.000Z");
    const hdrSnap = parseClaudeRateLimitHeaders(
      new Headers({
        "anthropic-ratelimit-unified-status": "allowed_warning",
        "anthropic-ratelimit-unified-5h-status": "allowed_warning",
        "anthropic-ratelimit-unified-5h-utilization": "0.82",
        "anthropic-ratelimit-unified-5h-reset": "1766750000",
        "anthropic-ratelimit-unified-7d-status": "allowed",
        "anthropic-ratelimit-unified-7d-utilization": "0.35",
        "anthropic-ratelimit-unified-7d-reset": "1767140000",
      }),
      now,
    );
    expect(hdrSnap).not.toBeNull();
    expect(hdrSnap!.source).toBe("headers");
    expect(hdrSnap!.status).toBe("allowed_warning");
    expect(hdrSnap!.windows).toHaveLength(2);
    const w5h = hdrSnap!.windows.find((w) => w.name === "5h")!;
    expect(w5h.usedPercent).toBe(82);
    expect(w5h.remainingPercent).toBe(18);
    expect(w5h.windowSeconds).toBe(18000);
    expect(w5h.resetAt).toBe(new Date(1766750000 * 1000).toISOString());

    const mockFetch: FetchLike = async (req) => {
      expect(req.url).toBe(CLAUDE_USAGE_URL);
      expect(req.headers.get("authorization")).toBe("Bearer claude-tok");
      expect(req.headers.get("anthropic-beta")).toBe("oauth-2025-04-20");
      return Response.json({
        five_hour: { utilization: 41.5, resets_at: "2026-12-26T14:00:00Z" },
        seven_day: { utilization: 19, resets_at: "2027-01-01T00:00:00Z" },
        seven_day_opus: { utilization: 5, resets_at: "2027-01-01T00:00:00Z" },
        seven_day_sonnet: { utilization: 22, resets_at: "2027-01-01T00:00:00Z" },
        extra_usage: { is_enabled: true, monthly_limit: 5000, used_credits: 1200, utilization: 24 },
      });
    };

    const pollSnap = await fetchClaudeUsageStats("claude-tok", mockFetch, now);
    expect(pollSnap.source).toBe("poll");
    expect(pollSnap.status).toBe("allowed");
    expect(pollSnap.windows.map((w) => w.name)).toEqual(["5h", "7d", "7d_sonnet", "7d_opus"]);
    expect(pollSnap.windows[0]!.usedPercent).toBe(41.5);
    expect(pollSnap.windows[0]!.remainingPercent).toBe(58.5);
    expect(pollSnap.extraUsage).toEqual({
      enabled: true,
      monthlyLimit: 5000,
      usedCredits: 1200,
      utilization: 24,
    });
  });
});

// ---------------------------------------------------------------------------
// 3. Codex Engine
// ---------------------------------------------------------------------------

describe("providers/codex", () => {
  it("builds Codex OAuth start spec and decodes id_token JWT claims", () => {
    const spec = startCodexOAuth();
    expect(spec.providerType).toBe("codex");
    expect(spec.redirectUri).toBe(CODEX_REDIRECT_URI);
    expect(spec.callbackPort).toBe(CODEX_CALLBACK_PORT);
    expect(spec.callbackPath).toBe(CODEX_CALLBACK_PATH);

    const url = new URL(spec.authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe(CODEX_AUTHORIZE_URL);
    expect(url.searchParams.get("client_id")).toBe(CODEX_CLIENT_ID);
    expect(url.searchParams.get("scope")).toBe(CODEX_AUTHORIZE_SCOPE);
    expect(url.searchParams.get("prompt")).toBe("login");
    expect(url.searchParams.get("id_token_add_organizations")).toBe("true");
    expect(url.searchParams.get("codex_cli_simplified_flow")).toBe("true");

    const jwt = makeJwt({
      email: "bob@example.com",
      sub: "user-123",
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct_codex_42",
        chatgpt_plan_type: "pro",
        chatgpt_user_id: "user_codex_9",
      },
    });
    const claims = parseCodexIdTokenJwt(jwt);
    expect(claims).not.toBeNull();
    expect(claims!.accountId).toBe("acct_codex_42");
    expect(claims!.planType).toBe("pro");
    expect(claims!.email).toBe("bob@example.com");
    expect(parseCodexIdTokenJwt("not-a-jwt")).toBeNull();
  });

  it("exchanges and refreshes Codex OAuth tokens via form-urlencoded POST", async () => {
    const session = startCodexOAuth({ state: "st_codex", codeVerifier: "c".repeat(64) });
    const idToken = makeJwt({
      email: "codex@example.com",
      "https://api.openai.com/auth": {
        chatgpt_account_id: "acct_xyz",
        chatgpt_plan_type: "plus",
      },
    });

    const forms: URLSearchParams[] = [];
    const mockFetch: FetchLike = async (req) => {
      expect(req.url).toBe(CODEX_TOKEN_URL);
      expect(req.headers.get("content-type")).toBe("application/x-www-form-urlencoded");
      forms.push(new URLSearchParams(await req.text()));
      return Response.json({
        access_token: "codex-at-1",
        refresh_token: "codex-rt-2",
        id_token: idToken,
        expires_in: 3600,
      });
    };

    const tokens = await exchangeCodexOAuth(
      `http://localhost:1455/auth/callback?code=codex_code&state=st_codex`,
      session,
      mockFetch,
    );
    expect(forms[0]!.get("grant_type")).toBe("authorization_code");
    expect(forms[0]!.get("client_id")).toBe(CODEX_CLIENT_ID);
    expect(forms[0]!.get("code")).toBe("codex_code");
    expect(forms[0]!.get("code_verifier")).toBe(session.codeVerifier);
    expect(tokens.accountId).toBe("acct_xyz");
    expect(tokens.planType).toBe("plus");
    expect(tokens.email).toBe("codex@example.com");

    const refreshed = await refreshCodexToken("codex-rt-1", mockFetch);
    expect(forms[1]!.get("grant_type")).toBe("refresh_token");
    expect(forms[1]!.get("refresh_token")).toBe("codex-rt-1");
    expect(forms[1]!.get("scope")).toBe(CODEX_REFRESH_SCOPE);
    expect(refreshed.refreshToken).toBe("codex-rt-2");

    // Missing or mismatched state must throw before any token exchange request.
    await expect(
      exchangeCodexOAuth("http://localhost:1455/auth/callback?code=evil_no_state", session, mockFetch),
    ).rejects.toThrow(/missing oauth state/i);
    await expect(
      exchangeCodexOAuth("http://localhost:1455/auth/callback?code=codex_code&state=wrong", session, mockFetch),
    ).rejects.toThrow(/state mismatch/i);
  });

  it("normalizes Codex Responses request body, strips unsupported keys, and supports synthetic /v1/models", async () => {
    const { body: normalized, downstreamWantsStream } = normalizeCodexRequestBody({
      model: "gpt-5.3-codex",
      input: "Write a test",
      store: true,
      stream: false,
      previous_response_id: "resp_prev",
      max_tokens: 1024,
      max_completion_tokens: 2048,
      temperature: 0.5,
      top_p: 0.9,
      truncation: "auto",
      user: "u_1",
      prompt_cache_options: { enabled: true },
      prompt_cache_retention: "24h",
    });

    expect(downstreamWantsStream).toBe(false);
    expect(normalized.store).toBe(false);
    expect(normalized.stream).toBe(true);
    expect(normalized.instructions).toBe("");
    expect(normalized.max_output_tokens).toBe(1024);
    expect(normalized.input).toEqual([
      { type: "message", role: "user", content: [{ type: "input_text", text: "Write a test" }] },
    ]);
    for (const forbidden of [
      "previous_response_id",
      "max_completion_tokens",
      "max_tokens",
      "temperature",
      "top_p",
      "truncation",
      "user",
      "prompt_cache_options",
      "prompt_cache_retention",
    ]) {
      expect(forbidden in normalized).toBe(false);
    }

    // Rewrite role: "system" -> "developer" inside input[] and keep stream: true.
    const plan = buildCodexForwardRequest({
      path: "/v1/responses",
      method: "POST",
      incomingHeaders: {
        authorization: "Bearer hk_client",
        "x-codex-turn-metadata": "meta-1",
      },
      bodyBytes: JSON.stringify({
        model: "gpt-5.3-codex",
        stream: true,
        instructions: "You are a coder.",
        input: [
          { role: "system", content: "Rules" },
          { role: "user", content: "Hi" },
        ],
      }),
      accessToken: "codex-access",
      accountId: "acct_123",
    });

    expect(plan.url).toBe(CODEX_UPSTREAM_URL);
    expect(plan.bufferCodexSseToJson).toBe(false);
    expect(plan.headers.get("authorization")).toBe("Bearer codex-access");
    expect(plan.headers.get("chatgpt-account-id")).toBe("acct_123");
    expect(plan.headers.get("originator")).toBe(CODEX_DEFAULT_ORIGINATOR);
    expect(plan.headers.get("accept")).toBe("text/event-stream");
    expect(plan.headers.get("x-codex-turn-metadata")).toBe("meta-1");
    const sent = JSON.parse(plan.body as string);
    expect(sent.input[0].role).toBe("developer");
    expect(sent.input[1].role).toBe("user");

    // Non-streaming caller sets bufferCodexSseToJson: true.
    const nonStreamPlan = buildCodexForwardRequest({
      path: "/responses",
      method: "POST",
      bodyBytes: JSON.stringify({ model: "gpt-5.2", input: "ping" }),
      accessToken: "codex-access",
      accountId: "acct_123",
    });
    expect(nonStreamPlan.bufferCodexSseToJson).toBe(true);

    // Generic GET /v1/models forwards LIVE to ChatGPT Codex /backend-api/codex/models (zero hardcoded catalog).
    const modelsPlan = buildCodexForwardRequest({
      path: "/v1/models",
      method: "GET",
      accessToken: "codex-access",
      accountId: "acct_123",
    });
    expect(modelsPlan.syntheticResponse).toBeUndefined();
    expect(modelsPlan.url).toBe(`${CODEX_MODELS_URL}?client_version=${CODEX_DEFAULT_CLIENT_VERSION}`);
    expect(modelsPlan.headers.get("authorization")).toBe("Bearer codex-access");
    expect(modelsPlan.headers.get("chatgpt-account-id")).toBe("acct_123");
    expect(modelsPlan.adaptCodexModelsList).toBe("openai");

    // Native Codex CLI GET /models?client_version=... forwards raw ChatGPT catalog untouched.
    const nativeModelsPlan = buildCodexForwardRequest({
      path: "/models",
      search: "?client_version=0.165.0",
      method: "GET",
      accessToken: "codex-access",
      accountId: "acct_123",
    });
    expect(nativeModelsPlan.url).toBe(`${CODEX_MODELS_URL}?client_version=0.165.0`);
    expect(nativeModelsPlan.adaptCodexModelsList).toBeUndefined();
    expect(nativeModelsPlan.syntheticResponse).toBeUndefined();

    // Adapt live ChatGPT `{ models: [...] }` into OpenAI `{ object: "list", data: [...] }`.
    expect(
      adaptCodexModelsResponse({
        models: [{ slug: "gpt-6.3-astra", title: "GPT-6.3 Astra" }, { id: "gpt-6.2-sol" }],
      }),
    ).toEqual({
      object: "list",
      data: [
        { id: "gpt-6.3-astra", object: "model", created: 1735689600, owned_by: "openai" },
        { id: "gpt-6.2-sol", object: "model", created: 1735689600, owned_by: "openai" },
      ],
    });

    // Optional explicit admin override still works when `models` is explicitly supplied.
    const overridePlan = buildCodexForwardRequest({
      path: "/v1/models",
      method: "GET",
      accessToken: "codex-access",
      models: [...CODEX_DEFAULT_MODELS],
    });
    expect(overridePlan.syntheticResponse).toBeDefined();
    const overrideJson = (await overridePlan.syntheticResponse!.json()) as { object: string; data: Array<{ id: string }> };
    expect(overrideJson.object).toBe("list");
    expect(overrideJson.data.map((m) => m.id)).toEqual([...CODEX_DEFAULT_MODELS]);

    const directModels = (await buildCodexModelsResponse(["gpt-5.3-codex"]).json()) as { data: Array<{ id: string }> };
    expect(directModels.data.map((m) => m.id)).toEqual(["gpt-5.3-codex"]);

    // Claude /models normalizes to /v1/models for live upstream passthrough.
    const claudeModelsPlan = buildClaudeForwardRequest({
      path: "/models",
      method: "GET",
      accessToken: "claude-tok",
    });
    expect(claudeModelsPlan.url).toBe("https://api.anthropic.com/v1/models");

    // Existing max_output_tokens is preserved even when max_tokens is also present.
    const { body: keepMaxOut } = normalizeCodexRequestBody({
      model: "gpt-5.3-codex",
      input: "hi",
      max_tokens: 100,
      max_output_tokens: 900,
    });
    expect(keepMaxOut.max_output_tokens).toBe(900);
    expect("max_tokens" in keepMaxOut).toBe(false);
  });

  it("buffers Codex SSE response into clean JSON for non-streaming callers while preserving rate-limit headers", async () => {
    const ssePayload = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress" } })}\n\n`,
      `event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", delta: "Hello" })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          model: "gpt-5.3-codex",
          output_text: "Hello",
          usage: { input_tokens: 12, output_tokens: 4 },
        },
      })}\n\n`,
    ].join("");

    const upstream = new Response(ssePayload, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "x-codex-primary-used-percent": "25",
      },
    });

    const buffered = await bufferCodexSseResponse(upstream);
    expect(buffered.status).toBe(200);
    expect(buffered.headers.get("content-type")).toContain("application/json");
    expect(buffered.headers.get("x-codex-primary-used-percent")).toBe("25");
    const json = (await buffered.json()) as Record<string, unknown>;
    expect(json.id).toBe("resp_1");
    expect(json.status).toBe("completed");
    expect(json.output_text).toBe("Hello");

    // Non-SSE error responses pass through unchanged.
    const rateLimited = new Response(JSON.stringify({ error: "rate_limited" }), {
      status: 429,
      headers: { "content-type": "application/json" },
    });
    const passthrough = await bufferCodexSseResponse(rateLimited);
    expect(passthrough.status).toBe(429);
    expect(await passthrough.json()).toEqual({ error: "rate_limited" });

    // SSE error event without response.completed produces a 502 error JSON.
    const errSse = new Response(`data: ${JSON.stringify({ type: "error", error: { message: "upstream failed" } })}\n\n`, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
    const bufferedErr = await bufferCodexSseResponse(errSse);
    expect(bufferedErr.status).toBe(502);
    expect(await bufferedErr.json()).toEqual({ type: "error", error: { message: "upstream failed" } });
  });

  it("parses passive x-codex-* rate-limit headers and polls wham/usage", async () => {
    expect(parseCodexRateLimitHeaders(new Headers())).toBeNull();

    const now = new Date("2026-12-26T10:00:00.000Z");
    const hdrSnap = parseCodexRateLimitHeaders(
      new Headers({
        "x-codex-plan-type": "plus",
        "x-codex-primary-used-percent": "40",
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-at": "1766750000",
        "x-codex-secondary-used-percent": "15",
        "x-codex-secondary-window-minutes": "10080",
        "x-codex-secondary-reset-at": "1767140000",
        "x-codex-codex-spark-used-percent": "88",
        "x-codex-codex-spark-window-minutes": "300",
        "x-codex-credits-has-credits": "true",
        "x-codex-credits-unlimited": "false",
        "x-codex-credits-balance": "14.25",
      }),
      now,
    );
    expect(hdrSnap).not.toBeNull();
    expect(hdrSnap!.planType).toBe("plus");
    expect(hdrSnap!.source).toBe("headers");
    expect(hdrSnap!.credits).toEqual({ hasCredits: true, unlimited: false, balance: 14.25 });
    const primary = hdrSnap!.windows.find((w) => w.name === "primary")!;
    expect(primary.usedPercent).toBe(40);
    expect(primary.remainingPercent).toBe(60);
    expect(primary.windowSeconds).toBe(18000);
    expect(primary.label).toBe("5-hour");
    const spark = hdrSnap!.windows.find((w) => w.name === "codex-spark")!;
    expect(spark.usedPercent).toBe(88);
    expect(spark.status).toBe("allowed_warning");

    const mockFetch: FetchLike = async (req) => {
      expect(req.url).toBe(CODEX_USAGE_URL);
      expect(req.headers.get("authorization")).toBe("Bearer codex-tok");
      expect(req.headers.get("chatgpt-account-id")).toBe("acct_1");
      return Response.json({
        plan_type: "pro",
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: { used_percent: 12, limit_window_seconds: 18000, reset_after_seconds: 3600 },
          secondary_window: { used_percent: 33, limit_window_seconds: 604800, reset_at: 1767140000 },
        },
        credits: { has_credits: true, unlimited: true, balance: "0" },
        additional_rate_limits: [
          {
            limit_name: "GPT-5.3-Codex-Spark",
            metered_feature: "codex_spark",
            rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 18000 } },
          },
        ],
      });
    };

    const pollSnap = await fetchCodexUsageStats("codex-tok", "acct_1", mockFetch, now);
    expect(pollSnap.source).toBe("poll");
    expect(pollSnap.planType).toBe("pro");
    expect(pollSnap.status).toBe("allowed");
    expect(pollSnap.windows).toHaveLength(3);
    expect(pollSnap.windows[0]!.resetAt).toBe("2026-12-26T11:00:00.000Z");
    expect(pollSnap.credits).toEqual({ hasCredits: true, unlimited: true, balance: "0" });
  });
});

// ---------------------------------------------------------------------------
// 4. Antigravity Engine
// ---------------------------------------------------------------------------

describe("providers/antigravity", () => {
  const consumerCreds = { clientId: "test-ag-consumer-id", clientSecret: "test-ag-consumer-secret" };
  const unifiedCreds = { clientId: "test-ag-unified-id", clientSecret: "test-ag-unified-secret" };

  it("supports built-in Consumer/Unified OAuth defaults plus env and explicit overrides", () => {
    // Zero-config defaults work out of the box.
    const consumerDefault = startAntigravityOAuth({ env: {} });
    expect(consumerDefault.providerType).toBe("antigravity");
    expect(consumerDefault.redirectUri).toBe(ANTIGRAVITY_REDIRECT_URI);
    expect(consumerDefault.callbackPort).toBe(ANTIGRAVITY_CALLBACK_PORT);
    expect(consumerDefault.callbackPath).toBe(ANTIGRAVITY_CALLBACK_PATH);
    expect(consumerDefault.metadata).toEqual({ clientVariant: "consumer" });
    const cDefUrl = new URL(consumerDefault.authorizeUrl);
    expect(`${cDefUrl.origin}${cDefUrl.pathname}`).toBe(ANTIGRAVITY_AUTHORIZE_URL);
    expect(cDefUrl.searchParams.get("client_id")).toBe(ANTIGRAVITY_CLIENTS.consumer.clientId);
    expect(cDefUrl.searchParams.get("scope")).toBe(ANTIGRAVITY_CONSUMER_SCOPES);
    expect(cDefUrl.searchParams.get("access_type")).toBe("offline");
    expect(cDefUrl.searchParams.get("prompt")).toBe("consent");

    const unifiedDefault = startAntigravityOAuth({ clientVariant: "unified", env: {} });
    expect(new URL(unifiedDefault.authorizeUrl).searchParams.get("client_id")).toBe(ANTIGRAVITY_CLIENTS.unified.clientId);

    // Partial override (only ID without secret) throws a clear error instead of mixing clients.
    expect(() => resolveAntigravityOAuthClient("consumer", { clientId: "only-id", env: {} })).toThrow(/both client ID and client secret/i);

    // Env override works cleanly.
    const consumerFromEnv = startAntigravityOAuth({
      env: {
        [ANTIGRAVITY_ENV_VARS.consumer.clientIdEnv]: consumerCreds.clientId,
        [ANTIGRAVITY_ENV_VARS.consumer.clientSecretEnv]: consumerCreds.clientSecret,
      },
    });
    expect(new URL(consumerFromEnv.authorizeUrl).searchParams.get("client_id")).toBe(consumerCreds.clientId);

    // Explicit per-provider override works cleanly.
    const unified = startAntigravityOAuth({ clientVariant: "unified", ...unifiedCreds });
    const uUrl = new URL(unified.authorizeUrl);
    expect(uUrl.searchParams.get("client_id")).toBe(unifiedCreds.clientId);
    expect(uUrl.searchParams.get("scope")).toBe(ANTIGRAVITY_UNIFIED_AUTHORIZE_SCOPE);
    expect(unified.metadata).toEqual({ clientVariant: "unified" });
  });

  it("exchanges Unified OAuth with automatic Workspace business-track fallback, userinfo, and project onboarding", async () => {
    const session = startAntigravityOAuth({
      clientVariant: "unified",
      state: "st_ag",
      codeVerifier: "a".repeat(64),
      ...unifiedCreds,
    });
    let refreshAttempt = 0;
    let pollAttempt = 0;

    const mockFetch: FetchLike = async (req) => {
      if (req.url === ANTIGRAVITY_TOKEN_URL) {
        const form = new URLSearchParams(await req.text());
        expect(form.get("client_id")).toBe(unifiedCreds.clientId);
        expect(form.get("client_secret")).toBe(unifiedCreds.clientSecret);
        if (form.get("grant_type") === "authorization_code") {
          return Response.json({
            access_token: "flex-at",
            refresh_token: "flex-rt",
            expires_in: 3600,
          });
        }
        if (form.get("grant_type") === "refresh_token") {
          refreshAttempt += 1;
          if (refreshAttempt === 1) {
            expect(form.get("scope")).toBe(ANTIGRAVITY_CONSUMER_SCOPES);
            return new Response("invalid_scope", { status: 400 });
          }
          expect(form.get("scope")).toBe(ANTIGRAVITY_BUSINESS_SCOPES);
          return Response.json({
            access_token: "biz-at",
            expires_in: 3600,
          });
        }
      }
      if (req.url === ANTIGRAVITY_USERINFO_URL) {
        expect(req.headers.get("authorization")).toBe("Bearer biz-at");
        return Response.json({ id: "goog-uid-1", email: "corp@company.com" });
      }
      if (req.url === `${ANTIGRAVITY_BASE_URL}/v1internal:loadCodeAssist`) {
        expect(req.headers.get("x-aicode-account-track")).toBe("business");
        expect(req.headers.get("user-agent")).toBe(ANTIGRAVITY_USER_AGENT);
        return Response.json({
          allowedTiers: [{ id: "standard-tier", isDefault: true }],
        });
      }
      if (req.url === `${ANTIGRAVITY_BASE_URL}/v1internal:onboardUser`) {
        return Response.json({ name: "operations/op-1", done: false });
      }
      if (req.url === `${ANTIGRAVITY_BASE_URL}/v1internal/operations/op-1`) {
        pollAttempt += 1;
        if (pollAttempt === 1) return Response.json({ name: "operations/op-1", done: false });
        return Response.json({
          name: "operations/op-1",
          done: true,
          response: { cloudaicompanionProject: { id: "proj-onboarded-42" } },
        });
      }
      return new Response("unexpected: " + req.url, { status: 404 });
    };

    const tokens = await exchangeAntigravityOAuth(
      "http://localhost:51121/oauth-callback?code=ag_code&state=st_ag",
      session,
      mockFetch,
      { pollIntervalMs: 0, ...unifiedCreds },
    );

    expect(tokens.accessToken).toBe("biz-at");
    expect(tokens.refreshToken).toBe("flex-rt");
    expect(tokens.email).toBe("corp@company.com");
    expect(tokens.accountId).toBe("goog-uid-1");
    expect(tokens.projectId).toBe("proj-onboarded-42");
    expect(tokens.planType).toBe("standard-tier");
    expect(tokens.metadata?.accountTrack).toBe("business");
    expect(refreshAttempt).toBe(2);
    expect(pollAttempt).toBe(2);

    // Direct refresh keeps refreshToken if Google omits it.
    const consumerRefresh = await refreshAntigravityToken(
      "cons-rt",
      { clientVariant: "consumer", ...consumerCreds },
      async (req) => {
        const f = new URLSearchParams(await req.text());
        expect(f.get("client_id")).toBe(consumerCreds.clientId);
        expect(f.get("client_secret")).toBe(consumerCreds.clientSecret);
        return Response.json({ access_token: "cons-at-new", expires_in: 1800 });
      },
    );
    expect(consumerRefresh.accessToken).toBe("cons-at-new");
    expect(consumerRefresh.refreshToken).toBe("cons-rt");

    // Direct discoverAntigravityProject when loadCodeAssist returns existing string projectId.
    const existing = await discoverAntigravityProject("tok", {}, async () =>
      Response.json({
        cloudaicompanionProject: "existing-proj-9",
        currentTier: { id: "free-tier" },
        paidTier: { id: "pro-tier" },
      }),
    );
    expect(existing).toEqual({
      projectId: "existing-proj-9",
      currentTier: "free-tier",
      paidTier: "pro-tier",
      planType: "pro-tier",
    });

    // Missing or mismatched state must throw before hitting Google token endpoint.
    await expect(
      exchangeAntigravityOAuth("http://localhost:51121/oauth-callback?code=ag_code", session, mockFetch, unifiedCreds),
    ).rejects.toThrow(/missing oauth state/i);
    await expect(
      exchangeAntigravityOAuth("http://localhost:51121/oauth-callback?code=ag_code&state=bad", session, mockFetch, unifiedCreds),
    ).rejects.toThrow(/state mismatch/i);
  });

  it("wraps Gemini REST requests into v1internal envelope and unwraps unary JSON & chunked SSE streams", async () => {
    const streamPlan = buildAntigravityForwardRequest({
      path: "/v1beta/models/gemini-2.5-pro:streamGenerateContent",
      search: "?alt=sse",
      method: "POST",
      bodyBytes: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
        system_instruction: { parts: [{ text: "be helpful" }] },
        generation_config: { temperature: 0.2 },
      }),
      accessToken: "ag-tok",
      projectId: "proj-1",
      accountTrack: "consumer",
      requestId: "agent-fixed-1",
    });

    expect(streamPlan.url).toBe(`${ANTIGRAVITY_BASE_URL}/v1internal:streamGenerateContent?alt=sse`);
    expect(streamPlan.unwrapAntigravitySse).toBe(true);
    expect(streamPlan.unwrapAntigravityJson).toBe(false);
    expect(streamPlan.headers.get("authorization")).toBe("Bearer ag-tok");
    expect(streamPlan.headers.get("user-agent")).toBe(ANTIGRAVITY_USER_AGENT);
    expect(streamPlan.headers.get("x-aicode-account-track")).toBe("consumer");
    expect(JSON.parse(streamPlan.body as string)).toEqual({
      project: "proj-1",
      requestId: "agent-fixed-1",
      request: {
        contents: [{ role: "user", parts: [{ text: "hello" }] }],
        systemInstruction: { parts: [{ text: "be helpful" }] },
        generationConfig: { temperature: 0.2 },
      },
      model: "gemini-2.5-pro",
      userAgent: "antigravity",
      requestType: "agent",
    });

    // Without /v1beta prefix + non-streaming generateContent + countTokens + models list.
    const unaryPlan = buildAntigravityForwardRequest({
      path: "/models/claude-sonnet-4-6:generateContent",
      method: "POST",
      bodyBytes: JSON.stringify({ contents: [] }),
      accessToken: "ag-tok",
      projectId: "proj-1",
    });
    expect(unaryPlan.url).toBe(`${ANTIGRAVITY_BASE_URL}/v1internal:generateContent`);
    expect(unaryPlan.unwrapAntigravityJson).toBe(true);
    expect(JSON.parse(unaryPlan.body as string).model).toBe("claude-sonnet-4-6");

    const countPlan = buildAntigravityForwardRequest({
      path: "/v1beta/models/gemini-2.5-pro:countTokens",
      method: "POST",
      bodyBytes: JSON.stringify({ contents: [] }),
      accessToken: "ag-tok",
      projectId: "proj-1",
    });
    expect(countPlan.url).toBe(`${ANTIGRAVITY_BASE_URL}/v1internal:countTokens`);

    const modelsPlan = buildAntigravityForwardRequest({
      path: "/v1beta/models",
      method: "GET",
      accessToken: "ag-tok",
      projectId: "proj-1",
    });
    expect(modelsPlan.url).toBe(`${ANTIGRAVITY_BASE_URL}/v1internal:fetchAvailableModels`);
    expect(modelsPlan.method).toBe("POST");
    expect(modelsPlan.adaptAntigravityModelsList).toBe("gemini");
    expect(adaptAntigravityModelsResponse({ models: { "gemini-2.5-pro": { displayName: "Gemini 2.5 Pro" } } }, "gemini")).toEqual({
      models: [
        {
          name: "models/gemini-2.5-pro",
          displayName: "Gemini 2.5 Pro",
          supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"],
        },
      ],
    });
    expect(adaptAntigravityModelsResponse({ models: { "gemini-2.5-pro": {} } }, "openai")).toEqual({
      object: "list",
      data: [{ id: "gemini-2.5-pro", object: "model", created: 1735689600, owned_by: "google" }],
    });

    // Unary JSON unwrapping (enveloped + pass-through for non-enveloped payloads).
    const wrappedUnary = JSON.stringify({
      response: { candidates: [{ content: { parts: [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 10 } },
      traceId: "tr-1",
    });
    expect(JSON.parse(unwrapAntigravityJsonBody(wrappedUnary))).toEqual({
      candidates: [{ content: { parts: [{ text: "ok" }] } }],
      usageMetadata: { promptTokenCount: 10 },
    });
    expect(unwrapAntigravityJsonBody('{"totalTokens":42}')).toBe('{"totalTokens":42}');

    // SSE stream unwrapping across arbitrary mid-line chunk boundaries.
    const sse1 = `data: ${JSON.stringify({ response: { candidates: [{ index: 0, content: { parts: [{ text: "Hel" }] } }] }, traceId: "1" })}\n\n`;
    const sse2 = `data: ${JSON.stringify({ response: { candidates: [{ index: 0, content: { parts: [{ text: "lo" }] } }], usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3 } }, traceId: "2" })}\n\n`;
    const full = sse1 + sse2;
    const unwrappedStream = createAntigravitySseUnwrapStream(
      makeChunkedStream([full.slice(0, 17), full.slice(17, 90), full.slice(90, 140), full.slice(140)]),
    );
    const outText = await readStreamText(unwrappedStream);
    const dataPayloads = outText
      .split("\n\n")
      .map((b) => b.trim())
      .filter(Boolean)
      .map((b) => JSON.parse(b.replace(/^data:\s*/, "")));

    expect(dataPayloads).toEqual([
      { candidates: [{ index: 0, content: { parts: [{ text: "Hel" }] } }] },
      {
        candidates: [{ index: 0, content: { parts: [{ text: "lo" }] } }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3 },
      },
    ]);

    // CRLF SSE chunks with comment and [DONE] pass through cleanly.
    const crlfSse = `: ping\r\n\r\ndata: ${JSON.stringify({ response: { candidates: [{ index: 0 }] } })}\r\n\r\ndata: [DONE]\r\n\r\n`;
    const crlfOut = await readStreamText(
      createAntigravitySseUnwrapStream(makeChunkedStream([crlfSse.slice(0, 7), crlfSse.slice(7, 35), crlfSse.slice(35)])),
    );
    expect(crlfOut).toContain(": ping\n\n");
    expect(crlfOut).toContain('data: {"candidates":[{"index":0}]}\n\n');
    expect(crlfOut).toContain("data: [DONE]\n\n");

    // Dynamic zero-hardcoding Antigravity model resolution (e.g. `agy` sending `gemini-4-neon` + `thinkingLevel: "HIGH"`).
    expect(parseAntigravityActionModel("/v1beta/models/gemini-4-neon:streamGenerateContent")).toBe("gemini-4-neon");
    expect(
      extractAntigravityThinkingLevel(
        JSON.stringify({ generationConfig: { thinkingConfig: { includeThoughts: true, thinkingLevel: "HIGH" } } }),
      ),
    ).toBe("high");
    expect(
      extractAntigravityThinkingLevel(JSON.stringify({ generation_config: { thinking_config: { thinking_level: "MINIMAL" } } })),
    ).toBe("low");
    const liveCatalog = ["gemini-4-neon-low", "gemini-4-neon-high", "gemini-3.8-flash-tiered", "gemini-3-flash"];
    expect(resolveAntigravityModelCandidate("gemini-4-neon", "high", liveCatalog)).toBe("gemini-4-neon-high");
    expect(resolveAntigravityModelCandidate("gemini-3.8-flash", undefined, liveCatalog)).toBe("gemini-3.8-flash-tiered");
    expect(resolveAntigravityModelCandidate("gemini-3-flash", "high", liveCatalog)).toBe("gemini-3-flash");
    expect(resolveAntigravityModelCandidate("gemini-5-new", "xhigh", [])).toBe("gemini-5-new-xhigh");
  });

  it("polls Antigravity quota via retrieveUserQuotaSummary and falls back to fetchAvailableModels", async () => {
    const now = new Date("2026-12-26T10:00:00.000Z");

    const directSnap = await fetchAntigravityUsageStats(
      "ag-tok",
      "proj-1",
      { now },
      async (req) => {
        expect(req.url).toBe(`${ANTIGRAVITY_BASE_URL}/v1internal:retrieveUserQuotaSummary`);
        return Response.json({
          buckets: [
            { modelId: "gemini-2.5-pro", remainingFraction: 0.75, resetTime: "2026-12-26T15:00:00Z" },
            { modelId: "claude-sonnet-4-6", remainingFraction: 0.15, resetTime: "2026-12-26T15:00:00Z" },
          ],
        });
      },
    );
    expect(directSnap.source).toBe("poll");
    expect(directSnap.status).toBe("allowed_warning");
    expect(directSnap.windows).toEqual([
      {
        name: "gemini-2.5-pro",
        label: "gemini-2.5-pro",
        usedPercent: 25,
        remainingPercent: 75,
        resetAt: "2026-12-26T15:00:00.000Z",
        status: "allowed",
      },
      {
        name: "claude-sonnet-4-6",
        label: "claude-sonnet-4-6",
        usedPercent: 85,
        remainingPercent: 15,
        resetAt: "2026-12-26T15:00:00.000Z",
        status: "allowed_warning",
      },
    ]);

    // Fallback when retrieveUserQuotaSummary returns 404.
    const called: string[] = [];
    const fallbackSnap = await fetchAntigravityUsageStats(
      "ag-tok",
      "proj-1",
      { now, accountTrack: "consumer" },
      async (req) => {
        called.push(req.url);
        if (req.url.endsWith(":retrieveUserQuotaSummary")) {
          return new Response("not found", { status: 404 });
        }
        return Response.json({
          models: {
            "gemini-2.5-pro": {
              displayName: "Gemini 2.5 Pro",
              quotaInfo: { remainingFraction: 0.9, resetTime: "2026-12-26T18:00:00Z" },
            },
          },
        });
      },
    );
    expect(called).toEqual([
      `${ANTIGRAVITY_BASE_URL}/v1internal:retrieveUserQuotaSummary`,
      `${ANTIGRAVITY_BASE_URL}/v1internal:fetchAvailableModels`,
    ]);
    expect(fallbackSnap.windows).toHaveLength(1);
    expect(fallbackSnap.windows[0]!.usedPercent).toBe(10);
    expect(fallbackSnap.windows[0]!.remainingPercent).toBe(90);

    // Throws ProviderHttpError if both fail.
    await expect(
      fetchAntigravityUsageStats("ag-tok", "proj-1", { now }, async () => new Response("unauthorized", { status: 401 })),
    ).rejects.toBeInstanceOf(ProviderHttpError);
  });
});

// ---------------------------------------------------------------------------
// 5. OpenAI-Compatible Engine
// ---------------------------------------------------------------------------

describe("providers/openai-compat", () => {
  it("joins baseUrl cleanly without duplicating /v1/v1 and strips client auth", () => {
    expect(joinOpenAiCompatUrl("https://api.openai.com/v1", "/v1/chat/completions")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(joinOpenAiCompatUrl("https://api.openai.com/v1/", "/v1/models", "?limit=10")).toBe(
      "https://api.openai.com/v1/models?limit=10",
    );
    expect(joinOpenAiCompatUrl("https://api.openai.com/v1", "/chat/completions")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(joinOpenAiCompatUrl("https://api.openai.com", "/v1/responses")).toBe(
      "https://api.openai.com/v1/responses",
    );
    expect(joinOpenAiCompatUrl("https://openrouter.ai/api/v1", "/v1/chat/completions")).toBe(
      "https://openrouter.ai/api/v1/chat/completions",
    );
    expect(joinOpenAiCompatUrl("https://api.example.com/v1", "/v1beta/models")).toBe(
      "https://api.example.com/v1/v1beta/models",
    );

    const body = JSON.stringify({ model: "gpt-4o", messages: [{ role: "user", content: "hi" }] });
    const plan = buildOpenAiCompatForwardRequest({
      path: "/v1/chat/completions",
      search: "?key=leaked_hub_key&foo=1",
      method: "POST",
      incomingHeaders: {
        authorization: "Bearer hk_client_secret",
        "x-api-key": "hk_client_secret",
        "content-type": "application/json",
      },
      bodyBytes: body,
      config: {
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-upstream",
        headers: {
          "HTTP-Referer": "https://helm.local",
          "X-Title": "Helm Hub",
        },
      },
    });

    expect(plan.url).toBe("https://openrouter.ai/api/v1/chat/completions?foo=1");
    expect(plan.headers.get("authorization")).toBe("Bearer sk-or-upstream");
    expect(plan.headers.get("x-api-key")).toBeNull();
    expect(plan.headers.get("http-referer")).toBe("https://helm.local");
    expect(plan.headers.get("x-title")).toBe("Helm Hub");
    expect(plan.body).toBe(body);
  });
});
