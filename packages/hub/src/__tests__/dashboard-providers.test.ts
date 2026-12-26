import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { renderDashboardHtml } from "../dashboard";
import { createHubServer, type HubServer } from "../server";
import { loadUsageDashboard, USAGE_DASHBOARD_SCRIPT } from "../usage-dashboard";
import { call } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeHub(): HubServer {
  const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-dash-"));
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));
  const hub = createHubServer({ dataDir, publicUrl: "https://hub.test", env: {}, log: () => {} });
  cleanups.push(() => hub.close());
  return hub;
}

describe("dashboard HTML: Providers tab, OAuth controls, USD limits & strict CSP", () => {
  test("serves self-contained CSP-compliant HTML with parseable JS and ASCII-only usage script", async () => {
    const hub = makeHub();
    const res = await call(hub, "GET", "/dashboard");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");

    const csp = res.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'unsafe-inline'");
    expect(csp).toContain("style-src 'unsafe-inline'");
    expect(csp).toContain("connect-src 'self'");

    const html = res.text;
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+rel=["']stylesheet/i);
    expect(html).not.toMatch(/\son(?:click|change|submit|input)=/i);
    expect(html).not.toContain("${");

    // USAGE_DASHBOARD_SCRIPT uses String.raw and must remain strictly ASCII-only with no backticks.
    expect(USAGE_DASHBOARD_SCRIPT).toMatch(/^[\x00-\x7f]*$/);
    expect(USAGE_DASHBOARD_SCRIPT).not.toContain("`");
    expect(USAGE_DASHBOARD_SCRIPT).not.toContain("${");

    // Inline script must parse cleanly with zero syntax errors.
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    expect(script.length).toBeGreaterThan(1000);
    expect(() => new Function(script)).not.toThrow();
  });

  test("includes Providers tab, Add Provider form, OAuth controls, quota refresh & explicit URL hints", () => {
    const html = renderDashboardHtml();

    // Providers tab registered right after overview and gated to admins alongside users.
    expect(html).toContain('var VIEWS = { overview: viewOverview, providers: viewProviders, users: viewUsers');
    expect(html).toContain('providers: "Providers"');
    expect(html).toContain('var ADMIN_TABS = { providers: true, users: true }');

    // Add Provider form with type selector, slug input, live /p/<slug> preview, and conditional fields.
    expect(html).toContain('id="create-provider"');
    expect(html).toContain('value="claude"');
    expect(html).toContain('value="codex"');
    expect(html).toContain('value="antigravity"');
    expect(html).toContain('value="openai_compatible"');
    expect(html).toContain('data-prov-slug-input="1"');
    expect(html).toContain('id="prov-slug-preview"');
    expect(html).toContain('data-prov-cond="openai_compatible"');
    expect(html).toContain('data-prov-cond="antigravity"');
    expect(html).toContain('name="baseUrl"');
    expect(html).toContain('name="apiKey"');
    expect(html).toContain('name="models"');
    expect(html).toContain('name="clientVariant"');
    expect(html).toContain('value="consumer"');
    expect(html).toContain('value="unified"');

    // Explicit endpoint URL + quick CLI hints.
    expect(html).toContain("Explicit Endpoint URL");
    expect(html).toContain("helm hub setup claude --provider ");
    expect(html).toContain("helm hub setup codex --provider ");
    expect(html).toContain("helm hub setup antigravity --provider ");
    expect(html).toContain("OPENAI_BASE_URL=");
    expect(html).toContain("API key configured");

    // Provider CRUD + stats endpoints.
    expect(html).toContain('"/api/admin/providers"');
    expect(html).toContain('"/api/admin/providers/"');
    expect(html).toContain('"/stats/refresh"');
    expect(html).toContain('"/api/admin/providers/stats?refresh=1"');
    expect(html).toContain("Refresh stats");

    // OAuth inline connect flow + CLI auth tip.
    expect(html).toContain("Connect OAuth Account");
    expect(html).toContain('"/oauth/start"');
    expect(html).toContain('"/oauth/complete"');
    expect(html).toContain('data-oauth-callback="');
    expect(html).toContain("Complete OAuth");
    expect(html).toContain('target="_blank" rel="noopener noreferrer"');
    expect(html).toContain("helm hub auth ");

    // Account management controls + stale stats cache reset on viewProviders reload.
    expect(html).toContain('"/accounts/"');
    expect(html).toContain('"/refresh"');
    expect(html).toContain("Refresh token");
    expect(html).toContain("async function viewProviders()");
    expect(html).toMatch(/async function viewProviders\(\)\s*\{[\s\S]*?prov\.statsById\s*=\s*\{\};/);
  });

  test("includes 5h / weekly / monthly USD budget controls in Create User and Edit User", () => {
    const html = renderDashboardHtml();

    // Create user form inputs.
    expect(html).toContain('name="limit5hUsd"');
    expect(html).toContain('name="limitWeeklyUsd"');
    expect(html).toContain('name="limitMonthlyUsd"');
    expect(html).toContain("5h USD Limit ($)");
    expect(html).toContain("Weekly (7d) USD Limit ($)");
    expect(html).toContain("Monthly USD Limit ($)");

    // Inline edit user inputs + summary formatter.
    expect(html).toContain('data-limit-5h-for="');
    expect(html).toContain('data-limit-weekly-for="');
    expect(html).toContain('data-limit-monthly-for="');
    expect(html).toContain('data-limit-for="');
    expect(html).toContain('data-providers-for="');
    expect(html).toContain(" / 5h");
    expect(html).toContain(" / 7d");
    expect(html).toContain("Save limits");

    // Inline named + exact custom API key creation & rename controls (no hardcoded dashboard label, no external CLIProxyAPI UI).
    expect(html).toContain('name="keyLabel"');
    expect(html).toContain('name="key"');
    expect(html).toContain("Leave blank to auto-generate hk_...");
    expect(html).toContain('data-create-key="');
    expect(html).toContain('data-rename-key="');
    expect(html).toContain('"/api/me/keys"');
    expect(html).toContain('"/api/admin/keys/"');
    expect(html).not.toContain('{ label: "dashboard" }');
    expect(html).not.toContain("/api/admin/cliproxy/status");
    expect(html).not.toContain("cliproxy-refresh");
    expect(html).not.toContain("HELM_HUB_CLIPROXY_URL");
  });

  test("wires Usage tab to bird's-eye overview, provider stats, and /api/me without any request-payload monitor UI", () => {
    const html = renderDashboardHtml();

    // Bird's-eye + provider stats + member /api/me API wiring.
    expect(html).toContain('"/api/admin/usage/overview?days="');
    expect(html).toContain('"/api/admin/providers/stats"');
    expect(html).toContain('"/api/me"');

    // Explicitly NO request payload / body inspector or live request monitoring UI.
    for (const forbidden of [
      "requestBody",
      "responseBody",
      "Request payload",
      "Response payload",
      "Inspect payload",
      "Payload inspector",
      "Live request monitor",
      "Request inspector",
    ]) {
      expect(html.toLowerCase()).not.toContain(forbidden.toLowerCase());
    }
  });
});

describe("usage dashboard: bird's-eye team budgets, quota health & member USD bars (browserless)", () => {
  const U = loadUsageDashboard();
  const NOW = Date.parse("2026-12-26T12:00:00.000Z");

  const baseCounters = {
    requests: 10,
    errors: 0,
    inputTokens: 100_000,
    outputTokens: 20_000,
    cacheReadTokens: 60_000,
    cacheWriteTokens: 5_000,
    reasoningTokens: 2_000,
    cacheHitRate: 0.6,
    audioSeconds: 0,
    estimatedCostUsd: 12.5,
    estimatedCacheSavingsUsd: 1.5,
  };

  const baseAnalytics = {
    bucket: "day",
    totals: {
      ...baseCounters,
      errorRate: 0,
      avgLatencyMs: 850,
      p95LatencyMs: 1400,
      avgTtftMs: 190,
      activeUsers: 2,
      activeModels: 3,
      cliProxyCostUsd: 12.5,
      directCostUsd: 0,
    },
    timeseries: [],
    hourlySeries: [],
    byUser: [],
    byModel: [],
    byServiceTier: [],
    byUpstream: [],
    filterOptions: { users: [], providers: ["claude", "codex"], models: [], kinds: ["llm"], serviceTiers: [], upstreams: [] },
  };

  const baseLogs = { total: 0, limit: 25, offset: 0, rows: [] };

  test("resetIn formats minutes, hours+minutes, days+hours, and expired timestamps", () => {
    expect(U.resetIn(new Date(NOW + 42 * 60_000).toISOString(), NOW)).toBe("42m");
    expect(U.resetIn(new Date(NOW + (3 * 60 + 15) * 60_000).toISOString(), NOW)).toBe("3h 15m");
    expect(U.resetIn(new Date(NOW + (2 * 24 + 5) * 3_600_000).toISOString(), NOW)).toBe("2d 5h");
    expect(U.resetIn(new Date(NOW - 10_000).toISOString(), NOW)).toBe("now");
    expect(U.resetIn(null, NOW)).toBe("");
    expect(U.resetIn(undefined, NOW)).toBe("");
  });

  test("renders admin bird's-eye user table with 5h/7d budget progress bars, reset countdowns, token breakdown & provider chips", () => {
    const overview = {
      days: 30,
      since: "2026-11-26T12:00:00.000Z",
      generatedAt: new Date(NOW - 60_000).toISOString(),
      totals: {
        users: 3,
        activeUsers: 2,
        requests: 42,
        errors: 1,
        inputTokens: 1_200_000,
        outputTokens: 300_000,
        cacheReadTokens: 800_000,
        cacheWriteTokens: 50_000,
        reasoningTokens: 10_000,
        totalTokens: 1_500_000,
        costUsd: 48.25,
        spent5hUsd: 16.5,
        spentWeeklyUsd: 48.25,
      },
      byProvider: [
        { provider: "claude", requests: 30, inputTokens: 900_000, outputTokens: 200_000, cacheReadTokens: 600_000, cacheWriteTokens: 50_000, reasoningTokens: 0, totalTokens: 1_100_000, costUsd: 35.0 },
        { provider: "codex", requests: 12, inputTokens: 300_000, outputTokens: 100_000, cacheReadTokens: 200_000, cacheWriteTokens: 0, reasoningTokens: 10_000, totalTokens: 400_000, costUsd: 13.25 },
      ],
      users: [
        {
          userId: "usr_alice",
          userName: "Alice <script>",
          email: "alice@company.com",
          role: "admin",
          disabled: false,
          budget: {
            window5h: {
              spentUsd: 16.0,
              limitUsd: 15.0,
              remainingUsd: 0,
              utilizationPercent: 106.67,
              resetAt: new Date(NOW + 2 * 3_600_000 + 30 * 60_000).toISOString(),
            },
            windowWeekly: {
              spentUsd: 40.0,
              limitUsd: 100.0,
              remainingUsd: 60.0,
              utilizationPercent: 40,
              resetAt: new Date(NOW + 4 * 86_400_000 + 6 * 3_600_000).toISOString(),
            },
          },
          requests: 35,
          errors: 1,
          inputTokens: 1_000_000,
          outputTokens: 250_000,
          cacheReadTokens: 700_000,
          cacheWriteTokens: 50_000,
          reasoningTokens: 10_000,
          totalTokens: 1_250_000,
          costUsd: 40.0,
          lastUsedAt: new Date(NOW - 300_000).toISOString(),
          byProvider: [
            { provider: "claude", requests: 25, inputTokens: 750_000, outputTokens: 175_000, cacheReadTokens: 550_000, cacheWriteTokens: 50_000, reasoningTokens: 0, totalTokens: 925_000, costUsd: 28.5 },
            { provider: "codex", requests: 10, inputTokens: 250_000, outputTokens: 75_000, cacheReadTokens: 150_000, cacheWriteTokens: 0, reasoningTokens: 10_000, totalTokens: 325_000, costUsd: 11.5 },
          ],
        },
        {
          userId: "usr_bob",
          userName: "Bob",
          email: "bob@company.com",
          role: "member",
          disabled: true,
          budget: {
            window5h: { spentUsd: 0.5, limitUsd: null, remainingUsd: null, utilizationPercent: null, resetAt: null },
            windowWeekly: { spentUsd: 8.25, limitUsd: 50.0, remainingUsd: 41.75, utilizationPercent: 16.5, resetAt: new Date(NOW + 6 * 86_400_000).toISOString() },
          },
          requests: 7,
          errors: 0,
          inputTokens: 200_000,
          outputTokens: 50_000,
          cacheReadTokens: 100_000,
          cacheWriteTokens: 0,
          reasoningTokens: 0,
          totalTokens: 250_000,
          costUsd: 8.25,
          lastUsedAt: new Date(NOW - 7200_000).toISOString(),
          byProvider: [
            { provider: "claude", requests: 7, inputTokens: 200_000, outputTokens: 50_000, cacheReadTokens: 100_000, cacheWriteTokens: 0, reasoningTokens: 0, totalTokens: 250_000, costUsd: 8.25 },
          ],
        },
      ],
    };

    const providerStats = {
      items: [
        {
          providerId: "prv_claude",
          slug: "claude",
          name: "Team Claude",
          type: "claude",
          enabled: true,
          accounts: [
            {
              id: "acc_c1",
              label: "Claude Max #1",
              email: "ops@company.com",
              planType: "max",
              disabled: false,
              cooldownUntil: null,
              quota: {
                planType: "max",
                status: "allowed_warning",
                windows: [
                  { name: "five_hour", label: "5-hour", usedPercent: 84, remainingPercent: 16, resetAt: new Date(NOW + 95 * 60_000).toISOString(), status: "allowed_warning" },
                  { name: "seven_day", label: "7-day", usedPercent: 32, remainingPercent: 68, resetAt: new Date(NOW + 3 * 86_400_000).toISOString(), status: "allowed" },
                ],
                fetchedAt: new Date(NOW - 30_000).toISOString(),
                source: "poll",
              },
              quotaUpdatedAt: new Date(NOW - 30_000).toISOString(),
              lastError: null,
            },
          ],
        },
        {
          providerId: "prv_agy",
          slug: "antigravity",
          name: "Antigravity Pool",
          type: "antigravity",
          enabled: true,
          accounts: [
            {
              id: "acc_a1",
              label: "Google Pro",
              email: "dev@company.com",
              planType: "pro",
              disabled: false,
              cooldownUntil: new Date(NOW + 1800_000).toISOString(),
              quota: {
                windows: [
                  { name: "gemini-2.5-pro", label: "Gemini 2.5 Pro", usedPercent: 15, remainingPercent: 85, resetAt: new Date(NOW + 4 * 3_600_000).toISOString(), status: "allowed" },
                ],
                fetchedAt: new Date(NOW - 120_000).toISOString(),
                source: "poll",
              },
              quotaUpdatedAt: new Date(NOW - 120_000).toISOString(),
              lastError: null,
            },
          ],
        },
      ],
    };

    const html = U.render(baseAnalytics, baseLogs, {
      range: "30d",
      filters: {},
      metric: "tokens",
      isAdmin: true,
      overview,
      providerStats,
      now: NOW,
    });

    // Bird's-eye header, totals strip, user table, XSS escaping, token breakdown, 5h/7d bars & resets.
    for (const expected of [
      "Bird&#39;s-Eye Team Usage &amp; Budgets",
      "Team 5h spend",
      "Team 7d spend",
      "Alice &lt;script&gt;",
      "alice@company.com",
      "1.25M",
      "1M in · 250K out · 700K cached",
      "$16.00",
      "/ $15.00",
      ">over<",
      "resets in 2h 30m",
      "$40.00",
      "/ $100",
      "resets in 4d 6h",
      "no limit",
      "badge danger\">disabled",
      "claude $28.50",
      "codex $11.50",
    ]) {
      expect(html).toContain(expected);
    }
    expect(html).not.toContain("Alice <script>");

    // Subscription Quota Health strip with Claude % used, Antigravity % left, reset labels & Refresh button.
    for (const expected of [
      "Subscription Quota Health",
      'data-u-act="refresh-stats"',
      "Claude Max #1",
      "5-hour",
      "84% used",
      "resets in 1h 35m",
      "7-day",
      "32% used",
      "resets in 3d",
      "Google Pro",
      "Gemini 2.5 Pro",
      "85% left",
      "resets in 4h",
      "cooldown",
    ]) {
      expect(html).toContain(expected);
    }

    // No request payload / body inspector rendered.
    expect(html.toLowerCase()).not.toContain("request payload");
    expect(html.toLowerCase()).not.toContain("response body");
  });

  test("birdseyeCard also supports flat legacy/alias user budget fields", () => {
    const flatOverview = {
      generatedAt: new Date(NOW).toISOString(),
      totals: { costUsd: 12, spent5hUsd: 4, spentWeeklyUsd: 12, totalTokens: 50_000, activeUsers: 1, users: 1 },
      users: [
        {
          userId: "usr_flat",
          name: "Flat User",
          email: "flat@company.com",
          role: "member",
          disabled: false,
          limit5hUsd: 10,
          spent5hUsd: 4,
          reset5hAt: new Date(NOW + 3_600_000).toISOString(),
          limitWeeklyUsd: 50,
          spentWeeklyUsd: 12,
          resetWeeklyAt: new Date(NOW + 5 * 86_400_000).toISOString(),
          tokensTotal: 50_000,
          inputTokens: 40_000,
          outputTokens: 10_000,
          cacheReadTokens: 20_000,
          costUsd: 12,
          requests: 5,
          byProvider: [{ provider: "claude", totalTokens: 50_000, costUsd: 12 }],
        },
      ],
    };

    const html = U.birdseyeCard(flatOverview, { isAdmin: true, now: NOW });
    expect(html).toContain("Flat User");
    expect(html).toContain("50K");
    expect(html).toContain("$4.00");
    expect(html).toContain("/ $10.00");
    expect(html).toContain("resets in 1h");
    expect(html).toContain("$12.00");
    expect(html).toContain("/ $50.00");
    expect(html).toContain("resets in 5d");
  });

  test("renders personal 5h & 7d USD budget bars for non-admin members (both me.budget and me.limits)", () => {
    const meWithLimits = {
      userId: "usr_mem",
      email: "member@company.com",
      limits: {
        window5h: { spentUsd: 6.25, limitUsd: 15, remainingUsd: 8.75, utilizationPercent: 41.67, resetAt: new Date(NOW + 120 * 60_000).toISOString() },
        windowWeekly: { spentUsd: 82.0, limitUsd: 100, remainingUsd: 18, utilizationPercent: 82, resetAt: new Date(NOW + 2 * 86_400_000).toISOString() },
      },
    };
    const memberHtml = U.render(baseAnalytics, baseLogs, {
      range: "30d",
      filters: {},
      metric: "tokens",
      isAdmin: false,
      me: meWithLimits,
      now: NOW,
    });
    expect(memberHtml).toContain("Your USD Budgets");
    expect(memberHtml).toContain("5-Hour Rolling Budget");
    expect(memberHtml).toContain("7-Day Weekly Budget");
    expect(memberHtml).toContain("$6.25");
    expect(memberHtml).toContain("/ $15.00");
    expect(memberHtml).toContain("resets in 2h");
    expect(memberHtml).toContain("$82.00");
    expect(memberHtml).toContain("/ $100");
    expect(memberHtml).toContain("resets in 2d");
    // Member view must never render admin-only bird's-eye table or subscription quota health.
    expect(memberHtml).not.toContain("Bird&#39;s-Eye Team Usage");
    expect(memberHtml).not.toContain("Subscription Quota Health");

    // Also verify HubIdentitySchema's `budget` field works identically.
    const bannerFromBudget = U.memberBudgetBanner(
      {
        budget: {
          window5h: { spentUsd: 3, limitUsd: 10, resetAt: new Date(NOW + 30 * 60_000).toISOString() },
          windowWeekly: { spentUsd: 20, limitUsd: 80, resetAt: null },
        },
      },
      NOW,
    );
    expect(bannerFromBudget).toContain("Your USD Budgets");
    expect(bannerFromBudget).toContain("$3.00");
    expect(bannerFromBudget).toContain("resets in 30m");
    expect(bannerFromBudget).toContain("$60.00 left");
  });

  test("renders live JSON responses from createHubServer endpoints (/api/admin/usage/overview, /api/admin/providers/stats, /api/me)", async () => {
    const hub = makeHub();
    const created = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: {
        email: "dev@team.test",
        name: "Dev One",
        role: "member",
        limit5hUsd: 20,
        limitWeeklyUsd: 100,
        limitMonthlyUsd: 300,
      },
    });
    expect(created.status).toBe(201);
    const devUserId = created.json.user.id as string;
    const devKey = created.json.apiKey.key as string;

    const provRes = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: { slug: "team-claude", name: "Team Claude", type: "claude" },
    });
    expect(provRes.status).toBe(201);
    const provId = provRes.json.provider.id as string;

    hub.store.createProviderAccount({
      providerId: provId,
      label: "Claude Max Pool",
      email: "max@team.test",
      planType: "max",
      accessToken: "tok_secret_never_shown",
      quota: {
        planType: "max",
        status: "allowed",
        windows: [
          { name: "five_hour", label: "5-hour", usedPercent: 42, remainingPercent: 58, resetAt: new Date(Date.now() + 3_600_000).toISOString() },
        ],
        fetchedAt: new Date().toISOString(),
        source: "poll",
      },
    });

    hub.store.logUsage({
      userId: devUserId,
      kind: "llm",
      provider: "team-claude",
      model: "claude-sonnet-4-6",
      inputTokens: 50_000,
      outputTokens: 10_000,
      cacheReadTokens: 30_000,
      audioSeconds: 0,
      estimatedCostUsd: 5.5,
      upstream: "native:claude",
      statusCode: 200,
    });

    const [analytics, logs, overview, stats, me] = await Promise.all([
      call(hub, "GET", "/api/usage/analytics", { key: hub.adminKey }),
      call(hub, "GET", "/api/usage/logs", { key: hub.adminKey }),
      call(hub, "GET", "/api/admin/usage/overview?days=30", { key: hub.adminKey }),
      call(hub, "GET", "/api/admin/providers/stats", { key: hub.adminKey }),
      call(hub, "GET", "/api/me", { key: devKey }),
    ]);

    expect(analytics.status).toBe(200);
    expect(logs.status).toBe(200);
    expect(overview.status).toBe(200);
    expect(stats.status).toBe(200);
    expect(me.status).toBe(200);

    const adminHtml = U.render(analytics.json, logs.json, {
      range: "30d",
      filters: {},
      metric: "tokens",
      isAdmin: true,
      overview: overview.json,
      providerStats: stats.json,
    });
    expect(adminHtml).toContain("Bird&#39;s-Eye Team Usage &amp; Budgets");
    expect(adminHtml).toContain("Dev One");
    expect(adminHtml).toContain("$5.50");
    expect(adminHtml).toContain("/ $20.00");
    expect(adminHtml).toContain("/ $100");
    expect(adminHtml).toContain("team-claude $5.50");
    expect(adminHtml).toContain("Subscription Quota Health");
    expect(adminHtml).toContain("Claude Max Pool");
    expect(adminHtml).toContain("42% used");
    expect(adminHtml).not.toContain("tok_secret_never_shown");

    const memberHtml = U.render(analytics.json, logs.json, {
      range: "30d",
      filters: {},
      metric: "tokens",
      isAdmin: false,
      me: me.json,
    });
    expect(memberHtml).toContain("Your USD Budgets");
    expect(memberHtml).toContain("5-Hour Rolling Budget");
    expect(memberHtml).toContain("7-Day Weekly Budget");
    expect(memberHtml).toContain("Monthly USD Budget");
    expect(memberHtml).toContain("$5.50");
    expect(memberHtml).toContain("/ $20.00");
    expect(memberHtml).not.toContain("Bird&#39;s-Eye Team Usage");
  });

  test("formats native:<type> upstreams cleanly across filters, routing split, and recent requests (never 'unspecified')", () => {
    expect(U.upstreamLabel("cliproxyapi")).toBe("Legacy proxy");
    expect(U.upstreamLabel("direct")).toBe("Direct");
    expect(U.upstreamLabel("native:claude")).toBe("Native Claude");
    expect(U.upstreamLabel("native:codex")).toBe("Native Codex");
    expect(U.upstreamLabel("native:antigravity")).toBe("Native Antigravity");
    expect(U.upstreamLabel("native:openai_compatible")).toBe("Native OpenAI-Compat");
    expect(U.upstreamLabel("")).toBe("unspecified");
    expect(U.upstreamLabel("unspecified")).toBe("unspecified");

    const analytics = {
      ...baseAnalytics,
      byUpstream: [
        { ...baseCounters, upstream: "native:claude", requests: 6 },
        { ...baseCounters, upstream: "native:codex", requests: 4 },
      ],
      filterOptions: {
        ...baseAnalytics.filterOptions,
        upstreams: ["native:claude", "native:codex", "native:antigravity", "native:openai_compatible"],
      },
    };
    const logs = {
      total: 2,
      limit: 25,
      offset: 0,
      rows: [
        {
          ...baseCounters,
          id: "u1",
          createdAt: new Date(NOW).toISOString(),
          userId: "usr_1",
          userName: "Alice",
          email: "a@team.test",
          kind: "llm",
          provider: "team-claude",
          model: "claude-sonnet-4-6",
          serviceTier: "",
          upstream: "native:claude",
          statusCode: 200,
          requests: 1,
          latencyMs: 500,
          ttftMs: 120,
        },
        {
          ...baseCounters,
          id: "u2",
          createdAt: new Date(NOW).toISOString(),
          userId: "usr_1",
          userName: "Alice",
          email: "a@team.test",
          kind: "llm",
          provider: "team-codex",
          model: "gpt-5.3-codex",
          serviceTier: "",
          upstream: "native:codex",
          statusCode: 200,
          requests: 1,
          latencyMs: 400,
          ttftMs: 90,
        },
      ],
    };

    const html = U.render(analytics, logs, { range: "30d", filters: { upstream: "native:claude" }, metric: "tokens", isAdmin: true });
    expect(html).toContain("Upstream: Native Claude");
    expect(html).toContain(">Native Claude</option>");
    expect(html).toContain(">Native Codex</option>");
    expect(html).toContain(">Native Antigravity</option>");
    expect(html).toContain(">Native OpenAI-Compat</option>");
    expect(html).toContain('class="badge accent">Native Claude</span>');
    expect(html).toContain('class="badge accent">Native Codex</span>');
    expect(html).not.toContain('class="badge ">unspecified</span>');
  });

  test("quotaHealthStrip displays quota.error when windows are empty (instead of 'No quota snapshot yet') and below stale windows", () => {
    const html = U.quotaHealthStrip(
      {
        items: [
          {
            providerId: "prv_1",
            slug: "claude",
            name: "Team Claude",
            type: "claude",
            enabled: true,
            accounts: [
              {
                id: "acc_err_empty",
                label: "Broken Poll",
                email: "broken@team.test",
                planType: "max",
                disabled: false,
                cooldownUntil: null,
                quota: { windows: [], fetchedAt: new Date(NOW).toISOString(), source: "poll", error: "Claude usage poll failed (HTTP 403)" },
                quotaUpdatedAt: new Date(NOW).toISOString(),
                lastError: null,
              },
              {
                id: "acc_err_stale",
                label: "Stale Poll",
                email: "stale@team.test",
                planType: "pro",
                disabled: false,
                cooldownUntil: null,
                quota: {
                  windows: [{ name: "five_hour", label: "5-hour", usedPercent: 55, remainingPercent: 45, resetAt: new Date(NOW + 3_600_000).toISOString() }],
                  fetchedAt: new Date(NOW).toISOString(),
                  source: "poll",
                  error: "upstream 502 during refresh",
                },
                quotaUpdatedAt: new Date(NOW).toISOString(),
                lastError: null,
              },
            ],
          },
        ],
      },
      NOW,
    );

    expect(html).toContain("Broken Poll");
    expect(html).toContain("Claude usage poll failed (HTTP 403)");
    expect(html).not.toContain("No quota snapshot yet");
    expect(html).toContain('badge danger">error');
    expect(html).toContain("Stale Poll");
    expect(html).toContain("55% used");
    expect(html).toContain("upstream 502 during refresh");
  });
});

describe("dashboard runtime execution: every admin tab and provider type renders with zero ReferenceErrors", () => {
  test("executes the inline dashboard script against a real HubServer with all 4 provider types (including Antigravity)", async () => {
    const hub = makeHub();
    hub.store.createProvider({ slug: "claude-team", name: "Team Claude", type: "claude" });
    hub.store.createProvider({ slug: "codex-main", name: "Team Codex", type: "codex" });
    const agy = hub.store.createProvider({
      slug: "agy-main",
      name: "Team Antigravity",
      type: "antigravity",
      config: { clientVariant: "consumer", oauthClientId: "test-ag-id", oauthClientSecret: "test-ag-secret" },
    });
    hub.store.createProvider({
      slug: "openrouter",
      name: "OpenRouter",
      type: "openai_compatible",
      config: { baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-or-test-key", models: ["openai/gpt-5.2"] },
    });
    await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "dev@team.test", name: "Dev User", role: "member", limit5hUsd: 10, limitWeeklyUsd: 50 },
    });

    const html = renderDashboardHtml();
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    expect(script.length).toBeGreaterThan(1000);

    const starterJson = /<script id="helm-starter-template"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";
    const schemaJson = /<script id="helm-template-schema"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";

    // Lightweight DOM + browser harness executing the exact inline script served by GET /dashboard.
    const viewEl = { id: "view", innerHTML: "", querySelectorAll: () => [] };
    const providersRootEl = { id: "providers-root", innerHTML: "" };
    const usersRootEl = { id: "users-root", innerHTML: "" };
    const meKeysRootEl = { id: "me-keys-root", innerHTML: "" };
    const rootEl = { id: "app", innerHTML: "" };
    const toastEl = { id: "toast", textContent: "", classList: { add() {}, remove() {} } };
    const listeners: Record<string, ((ev: unknown) => void)[]> = {};
    const storage = new Map<string, string>([["helm-hub-key", hub.adminKey]]);
    const location = { origin: "https://hub.test", hash: "#providers" };

    const win: Record<string, unknown> = {
      location,
      sessionStorage: {
        getItem: (k: string) => storage.get(k) ?? null,
        setItem: (k: string, v: string) => { storage.set(k, String(v)); },
        removeItem: (k: string) => { storage.delete(k); },
      },
      navigator: { clipboard: { writeText: async () => {} } },
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        (listeners[type] ??= []).push(fn);
      },
      history: { replaceState: (_s: unknown, _t: string, nextHash: string) => { location.hash = nextHash; } },
      confirm: () => true,
      fetch: async (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
        const headers = new Headers(init?.headers);
        const res = await hub.app.request(path, { method: init?.method ?? "GET", headers, body: init?.body });
        return res;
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
        if (id === "providers-root") return providersRootEl;
        if (id === "users-root") return usersRootEl;
        if (id === "me-keys-root") return meKeysRootEl;
        if (id === "toast") return toastEl;
        if (id === "helm-starter-template") return { textContent: starterJson };
        if (id === "helm-template-schema") return { textContent: schemaJson };
        return null;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => {
        (listeners[type] ??= []).push(fn);
      },
    };
    win.window = win;
    win.self = win;
    win.globalThis = win;
    win.document = doc;

    // Expose a tiny hook at the end of the IIFE? No — drive it through real hashchange & click events!
    const ctx = vm.createContext(win);
    vm.runInContext(script, ctx);

    const flush = async () => {
      for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
    };
    await flush();

    // 1. Initial `#providers` tab must render all 4 providers (including Antigravity) with zero errors.
    expect(viewEl.innerHTML).not.toContain("color:var(--danger)");
    expect(viewEl.innerHTML).not.toContain("is not defined");
    expect(viewEl.innerHTML).toContain("Team Claude");
    expect(viewEl.innerHTML).toContain("Team Codex");
    expect(viewEl.innerHTML).toContain("Team Antigravity");
    expect(viewEl.innerHTML).toContain("OpenRouter");
    expect(viewEl.innerHTML).toContain("/p/agy-main");
    expect(viewEl.innerHTML).toContain("OAuth client configured");
    expect(viewEl.innerHTML).not.toContain("test-ag-secret");
    expect(viewEl.innerHTML).not.toContain("sk-or-test-key");

    // 2. Toggle Edit form open on the Antigravity provider card via real delegated click handler.
    const clickTarget = {
      dataset: { act: "prov-edit-toggle", prov: agy.id },
      closest: (sel: string) => (sel.includes("[data-act]") ? clickTarget : null),
    };
    for (const fn of listeners.click ?? []) fn({ target: clickTarget, preventDefault() {} });
    await flush();
    expect(providersRootEl.innerHTML).not.toContain("color:var(--danger)");
    expect(providersRootEl.innerHTML).toContain(`data-edit-provider="${agy.id}"`);
    expect(providersRootEl.innerHTML).toContain('name="oauthClientId"');
    expect(providersRootEl.innerHTML).toContain("test-ag-id");
    expect(providersRootEl.innerHTML).not.toContain("test-ag-secret");

    // 3. Switch across every single admin tab and confirm zero runtime errors.
    for (const tab of ["overview", "users", "usage", "automations", "events", "issues", "template", "providers"]) {
      const tabBtn = {
        dataset: { tab },
        closest: (sel: string) => (sel.includes("[data-tab]") ? tabBtn : null),
      };
      for (const fn of listeners.click ?? []) fn({ target: tabBtn, preventDefault() {} });
      await flush();
      expect(viewEl.innerHTML).not.toContain("color:var(--danger)");
      expect(viewEl.innerHTML).not.toContain("is not defined");
      expect(viewEl.innerHTML.length).toBeGreaterThan(20);
    }

    // 4. Exercise Users & keys inline custom key creation + rename flows in VM against the live HubServer.
    const usersTabBtn = { dataset: { tab: "users" }, closest: (sel: string) => (sel.includes("[data-tab]") ? usersTabBtn : null) };
    for (const fn of listeners.click ?? []) fn({ target: usersTabBtn, preventDefault() {} });
    await flush();
    const devUser = hub.store.getUserByEmail("dev@team.test")!;
    expect(viewEl.innerHTML).toContain("dev@team.test");
    expect(viewEl.innerHTML).toContain("+ New key");

    // Toggle inline key creation form open for Dev User.
    const toggleBtn = {
      dataset: { act: "key-form-toggle", user: devUser.id, email: devUser.email, keyScope: "admin" },
      closest: (sel: string) => (sel.includes("[data-act]") ? toggleBtn : null),
    };
    for (const fn of listeners.click ?? []) fn({ target: toggleBtn, preventDefault() {} });
    await flush();
    expect(usersRootEl.innerHTML).toContain(`data-create-key="${devUser.id}"`);
    expect(usersRootEl.innerHTML).toContain("Leave blank to auto-generate hk_...");

    // Submit custom exact key + label via delegated form submit.
    const customExactKey = "vm-dashboard-exact-key-2026";
    const createKeyForm = {
      dataset: { createKey: devUser.id, email: devUser.email, keyScope: "admin" },
      label: { value: "Claude Code VM" },
      key: { value: customExactKey },
    };
    for (const fn of listeners.submit ?? []) fn({ target: createKeyForm, preventDefault() {} });
    await flush();
    expect(viewEl.innerHTML).toContain('id="api-key-reveal"');
    expect(viewEl.innerHTML).toContain("Claude Code VM");
    expect(viewEl.innerHTML).toContain(customExactKey);

    // Custom key immediately authenticates against /api/me.
    expect((await call(hub, "GET", "/api/me", { key: customExactKey })).status).toBe(200);

    // Rename that key via delegated inline rename form.
    const createdKeyRec = hub.store.listKeys(devUser.id).find((k) => k.label === "Claude Code VM")!;
    expect(createdKeyRec).toBeDefined();
    const renameOpenBtn = {
      dataset: { act: "key-rename-open", key: createdKeyRec.id, keyScope: "admin" },
      closest: (sel: string) => (sel.includes("[data-act]") ? renameOpenBtn : null),
    };
    for (const fn of listeners.click ?? []) fn({ target: renameOpenBtn, preventDefault() {} });
    await flush();
    expect(usersRootEl.innerHTML).toContain(`data-rename-key="${createdKeyRec.id}"`);

    const renameForm = {
      dataset: { renameKey: createdKeyRec.id, keyScope: "admin" },
      label: { value: "MacBook Pro Renamed" },
    };
    for (const fn of listeners.submit ?? []) fn({ target: renameForm, preventDefault() {} });
    await flush();
    expect(viewEl.innerHTML).toContain("MacBook Pro Renamed");
    expect(hub.store.getApiKey(createdKeyRec.id)?.label).toBe("MacBook Pro Renamed");
  });

  test("executes member dashboard Overview with self-service /api/me/keys custom key creation and rename", async () => {
    const hub = makeHub();
    const created = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "member@team.test", name: "Member One", role: "member", keyLabel: "Primary" },
    });
    expect(created.status).toBe(201);
    const memberKey = created.json.apiKey.key as string;
    const memberId = created.json.user.id as string;

    const html = renderDashboardHtml();
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    const starterJson = /<script id="helm-starter-template"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";
    const schemaJson = /<script id="helm-template-schema"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";

    const viewEl = { id: "view", innerHTML: "", querySelectorAll: () => [] };
    const meKeysRootEl = { id: "me-keys-root", innerHTML: "" };
    const rootEl = { id: "app", innerHTML: "" };
    const toastEl = { id: "toast", textContent: "", classList: { add() {}, remove() {} } };
    const listeners: Record<string, ((ev: unknown) => void)[]> = {};
    const storage = new Map<string, string>([["helm-hub-key", memberKey]]);
    const location = { origin: "https://hub.test", hash: "#overview" };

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
      fetch: async (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) =>
        hub.app.request(path, { method: init?.method ?? "GET", headers: new Headers(init?.headers), body: init?.body }),
      setTimeout, clearTimeout, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, Date, Math, JSON,
      Object, Array, Number, String, Boolean, RegExp, Error, Promise, Set, Map, Intl, parseInt, parseFloat, isFinite, isNaN,
    };
    win.window = win;
    win.self = win;
    win.globalThis = win;
    win.document = {
      getElementById: (id: string) => {
        if (id === "app") return rootEl;
        if (id === "view") return viewEl;
        if (id === "me-keys-root") return meKeysRootEl;
        if (id === "toast") return toastEl;
        if (id === "helm-starter-template") return { textContent: starterJson };
        if (id === "helm-template-schema") return { textContent: schemaJson };
        return null;
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (listeners[type] ??= []).push(fn); },
    };

    vm.runInContext(script, vm.createContext(win));
    const flush = async () => {
      for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 5));
    };
    await flush();

    expect(viewEl.innerHTML).not.toContain("color:var(--danger)");
    expect(viewEl.innerHTML).toContain("Your API keys");
    expect(viewEl.innerHTML).toContain("Primary");

    // Open self-service "+ New key" form and submit a custom exact key.
    const toggleBtn = { dataset: { act: "key-form-toggle", user: "me", keyScope: "me" }, closest: (sel: string) => (sel.includes("[data-act]") ? toggleBtn : null) };
    for (const fn of listeners.click ?? []) fn({ target: toggleBtn, preventDefault() {} });
    await flush();
    expect(meKeysRootEl.innerHTML).toContain('data-key-scope="me"');

    const myExactKey = "member-self-service-key-42";
    const createForm = {
      dataset: { createKey: memberId, email: "member@team.test", keyScope: "me" },
      label: { value: "Laptop CLI" },
      key: { value: myExactKey },
    };
    for (const fn of listeners.submit ?? []) fn({ target: createForm, preventDefault() {} });
    await flush();
    expect(viewEl.innerHTML).toContain('id="api-key-reveal"');
    expect(viewEl.innerHTML).toContain(myExactKey);
    expect((await call(hub, "GET", "/api/me", { key: myExactKey })).status).toBe(200);
  });
});
