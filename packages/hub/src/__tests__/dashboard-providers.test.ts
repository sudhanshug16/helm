import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vm from "node:vm";
import { HUB_VERSION } from "../context";
import { renderDashboardHtml } from "../dashboard";
import { createHubServer, type HubServer } from "../server";
import { loadUsageDashboard, USAGE_DASHBOARD_SCRIPT } from "../usage-dashboard";
import { acceptInvite, call } from "./helpers";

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

  test("includes pooled Providers cards, sub-choice add flow, plain account states, and no slug field for built-in providers", () => {
    const html = renderDashboardHtml();

    // Providers tab registered right after overview and gated to admins alongside users.
    expect(html).toContain('var VIEWS = { overview: viewOverview, account: viewAccount, providers: viewProviders, users: viewUsers');
    expect(html).toContain('providers: "Providers"');
    expect(html).toContain('var ADMIN_TABS = { providers: true, users: true, audit: true }');

    // Three fixed pooled providers + one sentence on each card + Other servers section.
    expect(html).toContain('var POOLED_TYPES = ["claude", "codex", "antigravity"]');
    expect(html).toContain("New chats go to the account with the most room. A chat stays with its account.");
    expect(html).toContain("Other servers");
    expect(html).toContain("Add another server");
    expect(html).toContain('id="create-provider"');
    expect(html).not.toContain('data-prov-type-select="1"');

    // Add another account + Subscription / API key sub-choice + OAuth + duplicate/expired/last-account messages.
    expect(html).toContain("Add another account");
    expect(html).toContain('data-act="prov-add-mode"');
    expect(html).toContain('"/oauth/start"');
    expect(html).toContain('"/oauth/complete"');
    expect(html).toContain('data-oauth-callback="');
    expect(html).toContain("Finish sign-in");
    expect(html).toContain('target="_blank" rel="noopener noreferrer"');
    expect(html).toContain("This account is already here. Its sign-in was renewed.");
    expect(html).toContain("This sign-in link expired. Start a fresh one to try again.");
    expect(html).toContain("helm hub auth ");
    expect(html).toContain("helm hub setup ");

    // Plain account states, running now / chats in 24 h, card switch, Try again now, Details, and stale stats cache reset.
    expect(html).toContain("Resting until ");
    expect(html).toContain(" rest until ");
    expect(html).toContain("Sign in again");
    expect(html).toContain("Try again now");
    expect(html).not.toContain("Clear rest");
    expect(html).toContain("Show each model");
    expect(html).toContain("prov-acct-more");
    expect(html).toContain("prov-err-details");
    expect(html).toContain("running now");
    expect(html).toContain("chats in 24 h");
    expect(html).toContain('role="switch"');
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('"/api/admin/providers"');
    expect(html).toContain('"/stats/refresh"');
    expect(html).toContain('"/api/admin/providers/stats?refresh=1"');
    expect(html).toContain("async function viewProviders()");
    expect(html).toMatch(/async function viewProviders\(\)\s*\{[\s\S]*?prov\.statsById\s*=\s*\{\};/);
  });

  test("includes 5h / weekly / monthly USD budget controls and provider checkboxes in Create User and Edit User", () => {
    const html = renderDashboardHtml();

    // Create user form inputs.
    expect(html).toContain('name="limit5hUsd"');
    expect(html).toContain('name="limitWeeklyUsd"');
    expect(html).toContain('name="limitMonthlyUsd"');
    expect(html).toContain("5h USD Limit ($)");
    expect(html).toContain("Weekly (7d) USD Limit ($)");
    expect(html).toContain("Monthly USD Limit ($)");

    // Inline edit user inputs + named provider checkboxes (no raw slug text inputs).
    expect(html).toContain('data-limit-5h-for="');
    expect(html).toContain('data-limit-weekly-for="');
    expect(html).toContain('data-limit-monthly-for="');
    expect(html).toContain('data-limit-for="');
    expect(html).toContain("data-prov-check-for");
    expect(html).toContain("data-invite-prov");
    expect(html).not.toContain('data-providers-for="');
    expect(html).not.toContain("comma-separated slugs");
    expect(html).toContain(" / 5h");
    expect(html).toContain(" / 7d");
    expect(html).toContain("Save limits");

    // An admin invites, resets, disables and deletes; there is nothing to make somebody's key with.
    for (const act of ["user-reset", "user-disable", "user-enable", "user-delete", "device-invite"]) expect(html).toContain(act);
    expect(html).toContain('"/api/me/keys"');
    expect(html).toContain('"/api/admin/keys/"');
    expect(html).not.toContain("+ New key");
    expect(html).not.toContain('name="keyLabel"');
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

    // Subscription Quota Health strip with unified % used (including Antigravity), reset labels & Refresh button.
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
      "Gemini models",
      "15% used",
      "resets in 4h",
      "cooldown",
    ]) {
      expect(html).toContain(expected);
    }
    expect(html).not.toContain("% left");

    // No request payload / body inspector rendered.
    expect(html.toLowerCase()).not.toContain("request payload");
    expect(html.toLowerCase()).not.toContain("response body");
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
    const devKey = await acceptInvite(hub, created.json.invite.url);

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

  test("renders usage per account within each provider (share, cache hit, XSS escaping) for admins only", () => {
    const analyticsWithAccounts = {
      ...baseAnalytics,
      byAccount: [
        {
          ...baseCounters,
          provider: "claude",
          accountId: "acc_c1",
          accountLabel: "Ana <script>Work",
          accountEmail: "ana@example.com",
          requests: 30,
          inputTokens: 600_000,
          outputTokens: 150_000,
          cacheReadTokens: 480_000,
          cacheHitRate: 0.8,
          estimatedCostUsd: 24.0,
        },
        {
          ...baseCounters,
          provider: "claude",
          accountId: "acc_c2",
          accountLabel: "Ben Team",
          accountEmail: "ben@example.com",
          requests: 20,
          inputTokens: 200_000,
          outputTokens: 50_000,
          cacheReadTokens: 150_000,
          cacheHitRate: 0.75,
          estimatedCostUsd: 8.0,
        },
        {
          ...baseCounters,
          provider: "codex",
          accountId: "acc_x1",
          accountLabel: "Codex Seat",
          accountEmail: "codex@example.com",
          requests: 15,
          inputTokens: 300_000,
          outputTokens: 100_000,
          cacheReadTokens: 200_000,
          cacheHitRate: 0.667,
          estimatedCostUsd: 10.5,
        },
      ],
    };

    const logsWithAcct = {
      total: 1,
      limit: 25,
      offset: 0,
      rows: [
        {
          ...baseCounters,
          id: "log_1",
          createdAt: new Date(NOW).toISOString(),
          userId: "usr_1",
          userName: "Ana",
          email: "ana@example.com",
          kind: "llm",
          provider: "claude",
          model: "claude-sonnet-4-6",
          serviceTier: "",
          upstream: "native:claude",
          accountId: "acc_c1",
          statusCode: 200,
          requests: 1,
          latencyMs: 320,
          ttftMs: 80,
        },
      ],
    };

    const adminHtml = U.render(analyticsWithAccounts, logsWithAcct, {
      range: "30d",
      filters: {},
      metric: "tokens",
      isAdmin: true,
      providerStats: {
        items: [
          {
            providerId: "prv_claude",
            slug: "claude",
            name: "Claude",
            type: "claude",
            enabled: true,
            accounts: [
              { id: "acc_c1", label: "Ana <script>Work", email: "ana@example.com", planType: "max", disabled: false, chats: 12, inUse: 2, limits: [] },
            ],
          },
        ],
      },
      now: NOW,
    });

    expect(adminHtml).toContain("Usage by account");
    expect(adminHtml).toContain("3 accounts");
    expect(adminHtml).toContain("share in Claude");
    expect(adminHtml).toContain("share in Codex");
    expect(adminHtml).toContain("Ana &lt;script&gt;Work");
    expect(adminHtml).not.toContain("Ana <script>Work");
    expect(adminHtml).toContain("ana@example.com");
    expect(adminHtml).toContain("Ben Team");
    expect(adminHtml).toContain("75%");
    expect(adminHtml).toContain("25%");
    expect(adminHtml).toContain("$24.00");
    expect(adminHtml).toContain("$8.00");
    expect(adminHtml).toContain("2 running now");
    expect(adminHtml).toContain("12 chats in 24 h");

    const memberHtml = U.render(analyticsWithAccounts, logsWithAcct, {
      range: "30d",
      filters: {},
      metric: "tokens",
      isAdmin: false,
      now: NOW,
    });
    expect(memberHtml).not.toContain("Usage by account");
    expect(memberHtml).not.toContain("Ben Team");
  });

  test("groups 20 Antigravity model windows by shared quota, shows % used, and expands Show each model when values differ", () => {
    const r3h = new Date(NOW + 3 * 3_600_000).toISOString();
    const r4h = new Date(NOW + 4 * 3_600_000).toISOString();
    const r45m = new Date(NOW + 45 * 60_000).toISOString();
    const twentyWindows = [
      // 9 Gemini models sharing the exact same quota (24% used, resets in 3h)
      ...["gemini-4-neon-high", "gemini-4-neon-medium", "gemini-4-neon-low", "gemini-helium-high", "gemini-helium-medium", "gemini-helium-low", "gemini-2.5-pro", "gemini-2.5-pro-high", "gemini-3-pro"].map((name) => ({
        name,
        remainingPercent: 76,
        resetAt: r3h,
      })),
      // 4 Flash models sharing one separate quota (10% used, resets in 4h)
      ...["gemini-3.1-flash-lite", "gemini-2.5-flash", "gemini-3.8-flash-tiered", "tab_flash_lite_preview"].map((name) => ({
        name,
        remainingPercent: 90,
        resetAt: r4h,
      })),
      // 5 Claude models with differing usage (fullest is 100% used, resets in 45m)
      { name: "claude-opus-5-5-high", remainingPercent: 0, resetAt: r45m },
      { name: "claude-opus-5-5-medium", remainingPercent: 0, resetAt: r45m },
      { name: "claude-sonnet-4-6-high", remainingPercent: 32, resetAt: r3h },
      { name: "claude-sonnet-4-6", remainingPercent: 45, resetAt: r3h },
      { name: "claude-haiku-4-5", remainingPercent: 60, resetAt: r3h },
      // 2 Other models sharing one quota (15% used, resets in 4h)
      { name: "tab_autocomplete_v2", remainingPercent: 85, resetAt: r4h },
      { name: "custom_embed_v1", remainingPercent: 85, resetAt: r4h },
    ];
    expect(twentyWindows).toHaveLength(20);

    const grouped = U.groupQuotaWindows(twentyWindows, "antigravity", NOW);
    expect(grouped.map((g) => ({ label: g.label, used: g.usedPercent, differs: g.differs, count: g.count }))).toEqual([
      { label: "Gemini models", used: 24, differs: false, count: 9 },
      { label: "Gemini Flash models", used: 10, differs: false, count: 4 },
      { label: "Claude models", used: 100, differs: true, count: 5 },
      { label: "Other models", used: 15, differs: false, count: 2 },
    ]);

    // When Flash shares the exact same percent and reset as Gemini, both collapse into one "Gemini models" bar.
    const sameQuota = twentyWindows.map((w) =>
      w.name.includes("flash") ? { ...w, remainingPercent: 76, resetAt: r3h } : w,
    );
    const collapsed = U.groupQuotaWindows(sameQuota, "antigravity", NOW);
    expect(collapsed.map((g) => ({ label: g.label, count: g.count }))).toEqual([
      { label: "Gemini models", count: 13 },
      { label: "Claude models", count: 5 },
      { label: "Other models", count: 2 },
    ]);

    const stripHtml = U.quotaHealthStrip(
      {
        items: [
          {
            providerId: "prv_agy",
            slug: "antigravity",
            name: "Antigravity",
            type: "antigravity",
            enabled: true,
            accounts: [
              { id: "acc_a1", label: "Cara Google", email: "cara@example.com", planType: "pro", disabled: false, quota: { windows: twentyWindows, fetchedAt: new Date(NOW).toISOString(), source: "poll" } },
            ],
          },
        ],
      },
      NOW,
    );
    expect(stripHtml).toContain("Gemini models");
    expect(stripHtml).toContain("24% used");
    expect(stripHtml).toContain("Gemini Flash models");
    expect(stripHtml).toContain("10% used");
    expect(stripHtml).toContain("Claude models");
    expect(stripHtml).toContain("100% used");
    expect(stripHtml).toContain("Show each model (5)");
    expect(stripHtml).toContain("claude-opus-5-5-high");
    expect(stripHtml).toContain("Other models");
    expect(stripHtml).not.toContain("% left");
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
    const devicesRootEl = { id: "devices-root", innerHTML: "" };
    const rootEl = { id: "app", innerHTML: "" };
    const toastEl = { id: "toast", textContent: "", classList: { add() {}, remove() {} } };
    const listeners: Record<string, ((ev: unknown) => void)[]> = {};
    const storage = new Map<string, string>([["helm-hub-key", hub.adminKey]]);
    const location = { origin: "https://hub.test", hash: "#providers" };
    const asked: string[] = [];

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
      confirm: (text: string) => { asked.push(text); return !text.startsWith("Sign out"); },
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
        if (id === "devices-root") return devicesRootEl;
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

    // 1. Initial `#providers` tab renders Claude, Codex, Antigravity cards + Other servers with zero errors.
    expect(viewEl.innerHTML).not.toContain("color:var(--danger)");
    expect(viewEl.innerHTML).not.toContain("is not defined");
    expect(rootEl.innerHTML).toContain(`Helm Hub <small>${HUB_VERSION}</small>`);
    expect(viewEl.innerHTML).toContain('data-provider-type="claude"');
    expect(viewEl.innerHTML).toContain('data-provider-type="codex"');
    expect(viewEl.innerHTML).toContain('data-provider-type="antigravity"');
    // No provider has 2+ accounts yet, so the pool-balance sentence is hidden.
    expect(viewEl.innerHTML).not.toContain("New chats go to the account with the most room. A chat stays with its account.");
    expect(viewEl.innerHTML).toContain("OpenRouter");
    expect(viewEl.innerHTML).not.toContain("test-ag-secret");
    expect(viewEl.innerHTML).not.toContain("sk-or-test-key");

    // 2. Toggle Edit form open on the OpenRouter (openai_compatible) server card via real delegated click handler.
    const openRouter = hub.store.getProviderBySlug("openrouter")!;
    const clickTarget = {
      dataset: { act: "prov-edit-toggle", prov: openRouter.id },
      closest: (sel: string) => (sel.includes("[data-act]") ? clickTarget : null),
    };
    for (const fn of listeners.click ?? []) fn({ target: clickTarget, preventDefault() {} });
    await flush();
    expect(providersRootEl.innerHTML).not.toContain("color:var(--danger)");
    expect(providersRootEl.innerHTML).toContain(`data-edit-provider="${openRouter.id}"`);
    expect(providersRootEl.innerHTML).toContain("https://openrouter.ai/api/v1");
    expect(providersRootEl.innerHTML).not.toContain("sk-or-test-key");
    void agy;

    // 3. Switch across every single admin tab and confirm zero runtime errors.
    for (const tab of ["overview", "setup", "apps", "users", "cloud", "usage", "automations", "events", "issues", "audit", "providers"]) {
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

    // 4. Create a user: the admin gets a link to send, and no key. Then a reset, after which there is another link.
    const click = async (dataset: Record<string, string>) => {
      const target = { dataset, closest: (sel: string) => (sel.includes(dataset.tab ? "[data-tab]" : "[data-act]") ? target : null) };
      for (const fn of listeners.click ?? []) fn({ target, preventDefault() {} });
      await flush();
    };
    await click({ tab: "users" });
    const field = (value = "") => ({ value });
    const form = { id: "create-user", dataset: {}, email: field("new@team.test"), name: field("New"), role: field("member"), providers: field(), limit: field(), limit5hUsd: field(), limitWeeklyUsd: field(), limitMonthlyUsd: field() };
    for (const fn of listeners.submit ?? []) fn({ target: form, preventDefault() {} });
    await flush();
    const linkIn = (text: string) => /https:\/\/[^\s"<]+\/join#[\w-]+/.exec(text)?.[0];
    const first = linkIn(viewEl.innerHTML)!;
    expect(viewEl.innerHTML).toContain("Send this link to new@team.test");
    expect(viewEl.innerHTML).toContain("Nobody is signed in. Invited until");
    expect(viewEl.innerHTML).not.toContain("hk_");
    const key = await acceptInvite(hub, first, "New's laptop");
    expect((await call(hub, "GET", "/api/me", { key })).status).toBe(200);
    await click({ act: "refresh" });
    expect(viewEl.innerHTML).toContain("New&#39;s laptop");
    // Signing out a device whose key is in use says what stops with it.
    const signOut = /data-act="revoke"[^>]*data-used="([^"]+)"/.exec(viewEl.innerHTML);
    expect(signOut).not.toBeNull();
    for (const used of [signOut![1]!, ""]) await click({ act: "revoke", key: "k", name: "New's laptop", keyScope: "admin", ...(used ? { used } : {}) });
    expect(asked.map((text) => text.includes("This key is still in use"))).toEqual([true, false]);
    expect(asked[0]).toContain("Claude Code, Codex and helm hub in a terminal");
    // One table for who it is and who is active.
    expect(viewEl.innerHTML).toContain("People");
    expect(viewEl.innerHTML).toMatch(/Joined <span[^>]*>/);
    expect(viewEl.innerHTML).toContain("Used AI not in 30 days");
    await click({ act: "user-reset", user: hub.store.getUserByEmail("new@team.test")!.id, email: "new@team.test" });
    expect((await call(hub, "GET", "/api/me", { key })).status).toBe(401);
    expect(linkIn(viewEl.innerHTML)).toBeDefined();
    expect(linkIn(viewEl.innerHTML)).not.toBe(first);
    await click({ tab: "audit" });
    expect(viewEl.innerHTML).toContain("Reset the account");
  });

  test("the person's own account tab: devices, a link for another one, a key for a tool, and the log", async () => {
    const hub = makeHub();
    const created = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "member@team.test", name: "Member One", role: "member" },
    });
    expect(created.status).toBe(201);
    const memberKey = await acceptInvite(hub, created.json.invite.url, "Primary");

    const html = renderDashboardHtml();
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    const starterJson = /<script id="helm-starter-template"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";
    const schemaJson = /<script id="helm-template-schema"[^>]*>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? "{}";

    const viewEl = { id: "view", innerHTML: "", querySelectorAll: () => [] };
    const devicesRootEl = { id: "devices-root", innerHTML: "" };
    const rootEl = { id: "app", innerHTML: "" };
    const toastEl = { id: "toast", textContent: "", classList: { add() {}, remove() {} } };
    const listeners: Record<string, ((ev: unknown) => void)[]> = {};
    const storage = new Map<string, string>([["helm-hub-key", memberKey]]);
    const location = { origin: "https://hub.test", hash: "#account" };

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
        if (id === "devices-root") return devicesRootEl;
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
    expect(viewEl.innerHTML).toContain("Primary");
    expect(viewEl.innerHTML).toContain("Signed in a device with an invite");

    const click = async (act: string) => {
      const target = { dataset: { act }, closest: (sel: string) => (sel.includes("[data-act]") ? target : null) };
      for (const fn of listeners.click ?? []) fn({ target, preventDefault() {} });
      await flush();
    };
    await click("device-invite");
    const link = /https:\/\/[^\s"<]+\/join#[\w-]+/.exec(viewEl.innerHTML)![0];
    expect((await call(hub, "GET", "/api/me", { key: await acceptInvite(hub, link, "Phone") })).json.email).toBe("member@team.test");

    await click("key-form-toggle");
    expect(devicesRootEl.innerHTML).toContain('id="create-key"');
    for (const fn of listeners.submit ?? []) fn({ target: { id: "create-key", dataset: {}, label: { value: "Laptop CLI" } }, preventDefault() {} });
    await flush();
    const made = /hk_[\w-]{43}/.exec(viewEl.innerHTML)![0];
    expect((await call(hub, "GET", "/api/me", { key: made })).status).toBe(200);
    expect(viewEl.innerHTML).toContain("Phone");
    await click("dismiss-reveal");
    expect(viewEl.innerHTML).not.toContain(made);
  });

  test("pooled Providers flows: empty cards, all account states, duplicate renewal, expired sign-in, and removing the last account", async () => {
    const html = renderDashboardHtml();
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    const jsonRes = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

    const nowMs = Date.now();
    const inTwoHours = new Date(nowMs + 2 * 3_600_000).toISOString();
    const restUntilIso = new Date(nowMs + 45 * 60_000).toISOString();
    const hh = String(new Date(restUntilIso).getHours()).padStart(2, "0");
    const mm = String(new Date(restUntilIso).getMinutes()).padStart(2, "0");
    const restClock = `${hh}:${mm}`;

    let providersData: Array<Record<string, unknown>> = [
      {
        id: "prv_claude",
        slug: "claude",
        name: "Claude",
        type: "claude",
        enabled: true,
        endpointUrl: "https://hub.test/p/claude",
        protocol: "anthropic",
        accountCount: 3,
        activeAccountCount: 2,
        accounts: [
          {
            id: "acc_ana",
            providerId: "prv_claude",
            kind: "subscription",
            label: "Ana <img src=x>Work",
            email: "ana@example.com",
            planType: "max",
            disabled: false,
            chats: 9,
            inUse: 2,
            limits: [],
            cooldownUntil: null,
            lastError: null,
            quota: {
              planType: "max",
              windows: [{ name: "five_hour", label: "5-hour", usedPercent: 35, resetAt: inTwoHours }],
              fetchedAt: new Date(nowMs - 60_000).toISOString(),
              source: "poll",
            },
          },
          {
            id: "acc_rest",
            providerId: "prv_claude",
            kind: "subscription",
            label: "Ben Seat",
            email: "ben@example.com",
            planType: "pro",
            disabled: false,
            chats: 4,
            inUse: 0,
            limits: [{ group: "*", until: restUntilIso }],
            cooldownUntil: restUntilIso,
            lastError: "HTTP 429 rate limited",
            quota: null,
          },
          {
            id: "acc_off",
            providerId: "prv_claude",
            kind: "subscription",
            label: "Paused Seat",
            email: "paused@example.com",
            planType: "pro",
            disabled: true,
            chats: 0,
            inUse: 0,
            limits: [],
            cooldownUntil: null,
            lastError: null,
            quota: null,
          },
        ],
      },
      {
        id: "prv_agy",
        slug: "antigravity",
        name: "Antigravity",
        type: "antigravity",
        enabled: true,
        endpointUrl: "https://hub.test/p/antigravity",
        protocol: "gemini",
        accountCount: 2,
        activeAccountCount: 2,
        accounts: [
          {
            id: "acc_agy_1",
            providerId: "prv_agy",
            kind: "subscription",
            label: "Cara Google",
            email: "cara@example.com",
            planType: "pro",
            disabled: false,
            chats: 5,
            inUse: 1,
            limits: [{ group: "claude", until: restUntilIso }],
            cooldownUntil: null,
            lastError: null,
            quota: {
              windows: [{ name: "gemini-pro", label: "Gemini Pro", remainingPercent: 80, resetAt: inTwoHours }],
              fetchedAt: new Date(nowMs - 120_000).toISOString(),
              source: "poll",
            },
          },
          {
            id: "acc_agy_expired",
            providerId: "prv_agy",
            kind: "subscription",
            label: "Dan Old",
            email: "dan@example.com",
            planType: "pro",
            disabled: false,
            chats: 0,
            inUse: 0,
            limits: [],
            cooldownUntil: null,
            lastError: "token refresh failed: invalid_grant",
            quota: null,
          },
        ],
      },
    ];

    let completeMode: "renew" | "expired" = "renew";
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];

    const viewEl = { id: "view", innerHTML: "", querySelectorAll: () => [] };
    const providersRootEl = { id: "providers-root", innerHTML: "" };
    const rootEl = { id: "app", innerHTML: "" };
    const toastEl = { id: "toast", textContent: "", classList: { add() {}, remove() {} } };
    const listeners: Record<string, ((ev: unknown) => void)[]> = {};
    const storage = new Map<string, string>([["helm-hub-key", "admin-test-key"]]);
    let cbInputValue = "http://localhost:1455/callback?code=ok&state=st1";

    const win: Record<string, unknown> = {
      location: { origin: "https://hub.test", hash: "#providers" },
      sessionStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      navigator: { onLine: true, clipboard: { writeText: async () => {} } },
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (listeners[type] ??= []).push(fn); },
      history: { replaceState: () => {} },
      confirm: () => true,
      fetch: async (path: string, init?: { method?: string; body?: string }) => {
        const method = init?.method ?? "GET";
        const body = init?.body ? JSON.parse(init.body) : undefined;
        calls.push({ method, path, body });
        if (path === "/api/session") return jsonRes({ kind: "admin", role: "admin", isAdmin: true, user: null, hubVersion: "0.2.16" });
        if (path === "/api/approvals") return jsonRes({ items: [] });
        if (path === "/api/admin/providers" && method === "GET") return jsonRes({ items: providersData });
        if (path === "/api/admin/providers" && method === "POST") {
          const created = { id: `prv_${body.type}`, slug: body.slug, name: body.name, type: body.type, enabled: true, accounts: [], accountCount: 0, activeAccountCount: 0 };
          providersData.push(created);
          return jsonRes({ provider: created }, 201);
        }
        if (path === "/api/admin/providers/prv_claude/oauth/start" && method === "POST") {
          return jsonRes({ sessionId: "oas_1", state: "st1", authorizeUrl: "https://auth.example.com/claude", redirectUri: "http://localhost:1455/callback" });
        }
        if (path === "/api/admin/providers/prv_claude/oauth/complete" && method === "POST") {
          if (completeMode === "expired") return jsonRes({ error: "invalid or expired OAuth session" }, 400);
          return jsonRes({ account: { id: "acc_ana", email: "ana@example.com", label: "Ana Work" }, renewed: true }, 201);
        }
        if (path === "/api/admin/providers/prv_codex" && method === "PATCH") {
          const p = providersData.find((x) => x.id === "prv_codex")!;
          p.enabled = body.enabled;
          return jsonRes({ provider: p });
        }
        if (path.startsWith("/api/admin/providers/prv_claude/accounts/") && method === "DELETE") {
          const id = path.split("/").pop();
          const cl = providersData.find((x) => x.id === "prv_claude")!;
          cl.accounts = (cl.accounts as Array<{ id: string }>).filter((a) => a.id !== id);
          return jsonRes({ ok: true });
        }
        return jsonRes({ error: "not found" }, 404);
      },
      setTimeout, clearTimeout, encodeURIComponent, decodeURIComponent, URL, URLSearchParams, Date, Math, JSON,
      Object, Array, Number, String, Boolean, RegExp, Error, Promise, Set, Map, Intl, parseInt, parseFloat, isFinite, isNaN,
    };
    win.window = win;
    win.self = win;
    win.globalThis = win;
    win.document = {
      documentElement: { setAttribute() {}, removeAttribute() {} },
      getElementById: (id: string) => {
        if (id === "app") return rootEl;
        if (id === "view") return viewEl;
        if (id === "providers-root") return providersRootEl;
        if (id === "toast") return toastEl;
        return null;
      },
      querySelector: (sel: string) => {
        if (sel.includes("data-oauth-callback")) return { value: cbInputValue };
        if (sel.includes("data-oauth-label")) return { value: "" };
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (listeners[type] ??= []).push(fn); },
    };

    vm.runInContext(script, vm.createContext(win));
    const flush = async () => { for (let i = 0; i < 12; i++) await new Promise((r) => setTimeout(r, 4)); };
    await flush();

    // 1. All 3 cards render even though Codex has no provider row yet; pool sentence appears ONCE at the top.
    const rendered = viewEl.innerHTML;
    expect(rendered).toContain('data-provider-type="claude"');
    expect(rendered).toContain('data-provider-type="codex"');
    expect(rendered).toContain('data-provider-type="antigravity"');
    expect(rendered).toContain("No Codex account yet.");
    expect(rendered.split("New chats go to the account with the most room. A chat stays with its account.").length - 1).toBe(1);
    // Plain states, XSS escaping, running now / chats in 24 h, resets in 2 h, unified % used, Try again now, Details.
    expect(rendered).toContain("Ana &lt;img src=x&gt;Work");
    expect(rendered).not.toContain("<img src=x>");
    expect(rendered).toContain(">Ready<");
    expect(rendered).toContain(`>Resting until ${restClock}<`);
    expect(rendered).toContain(`>Claude models rest until ${restClock}<`);
    expect(rendered).toContain(">Sign in again<");
    expect(rendered).toContain(">Try again now<");
    expect(rendered).toContain("<summary>Details</summary>");
    expect(rendered).toContain(">Off<");
    expect(rendered).toContain("2 running now");
    expect(rendered).toContain("9 chats in 24 h");
    expect(rendered).toContain("resets in 2 h");
    expect(rendered).toContain("20% used");
    expect(rendered).not.toContain("% left");
    expect(rendered).toContain("Add another account");

    const click = async (dataset: Record<string, string>) => {
      const target = { dataset, closest: (sel: string) => (sel.includes("[data-act]") ? target : null) };
      for (const fn of listeners.click ?? []) fn({ target, preventDefault() {} });
      await flush();
    };

    // 2. Open "Add another account" on Claude -> sub-choice Subscription / API key -> expired OAuth error -> renew duplicate account.
    await click({ act: "prov-add-open", type: "claude", prov: "prv_claude" });
    expect(providersRootEl.innerHTML).toContain("Subscription");
    expect(providersRootEl.innerHTML).toContain("API key");
    expect(providersRootEl.innerHTML).toContain("Open Claude sign-in");

    completeMode = "expired";
    await click({ act: "oauth-complete", type: "claude" });
    expect(providersRootEl.innerHTML).toContain("This sign-in link expired. Start a fresh one to try again.");
    expect(providersRootEl.innerHTML).toContain("Start fresh sign-in");

    completeMode = "renew";
    await click({ act: "oauth-complete", type: "claude" });
    expect(viewEl.innerHTML).toContain("This account is already here. Its sign-in was renewed.");

    // 3. Pausing placeholder Codex card creates its row and turns it off.
    await click({ act: "prov-toggle", type: "codex", prov: "", enabled: "1" });
    expect(calls.some((c) => c.method === "POST" && c.path === "/api/admin/providers" && (c.body as { slug?: string })?.slug === "codex")).toBe(true);
    expect(calls.some((c) => c.method === "PATCH" && c.path === "/api/admin/providers/prv_codex" && (c.body as { enabled?: boolean })?.enabled === false)).toBe(true);
    expect(viewEl.innerHTML).toContain("Codex is paused.");

    // 4. Removing the last remaining account on Claude shows a clear warning and notice.
    const claude = providersData.find((x) => x.id === "prv_claude")!;
    claude.accounts = [(claude.accounts as Array<{ id: string }>)[0]!];
    await click({ act: "refresh" });
    await click({ act: "acct-remove-ask", key: "claude:acc_ana" });
    expect(providersRootEl.innerHTML).toContain("This is the last Claude account.");
    await click({ act: "acct-delete", prov: "prv_claude", acct: "acc_ana", type: "claude", last: "1" });
    expect(viewEl.innerHTML).toContain("Last Claude account removed.");
    expect(viewEl.innerHTML).toContain("No Claude account yet.");
  });

  test("real Part A Hub engine end-to-end: add second Codex account, both rest, Try again now, remove one, and byAccount usage", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "helm-hub-pool-e2e-"));
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }));

    let codexStatus = 200;
    let exchangeSeq = 0;
    const makeJwt = (payload: Record<string, unknown>) =>
      `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.sig`;

    const hub = createHubServer({
      dataDir,
      publicUrl: "https://hub.test",
      env: {},
      log: () => {},
      fetch: async (req) => {
        const url = req.url;
        if (url.includes("auth.openai.com/oauth/token")) {
          exchangeSeq += 1;
          const email = exchangeSeq === 1 ? "ana@example.com" : "ben@example.com";
          const acctId = exchangeSeq === 1 ? "acct_ana" : "acct_ben";
          const idToken = makeJwt({
            email,
            "https://api.openai.com/auth": { chatgpt_account_id: acctId, chatgpt_plan_type: "plus" },
          });
          return Response.json({
            access_token: `tok_${acctId}`,
            refresh_token: `ref_${acctId}`,
            id_token: idToken,
            expires_in: 3600,
          });
        }
        if (url.includes("/wham/usage")) {
          return Response.json({
            plan_type: "plus",
            rate_limit: {
              primary_window: { used_percent: 30, reset_at: Math.floor(Date.now() / 1000) + 7200 },
              secondary_window: { used_percent: 15, reset_at: Math.floor(Date.now() / 1000) + 345600 },
            },
          });
        }
        if (url.includes("/backend-api/codex/responses")) {
          if (codexStatus === 429) {
            return Response.json(
              { error: { type: "usage_limit_reached", resets_in_seconds: 1800 } },
              { status: 429, headers: { "retry-after": "1800" } },
            );
          }
          const sse = [
            `data: ${JSON.stringify({ type: "response.output_text.done", text: "ok" })}\n\n`,
            `data: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", model: "gpt-5.3-codex", usage: { input_tokens: 1200, output_tokens: 200, input_tokens_details: { cached_tokens: 800 } } } })}\n\n`,
          ].join("");
          return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
        }
        return Response.json({ error: `unexpected fetch ${url}` }, { status: 500 });
      },
    });
    cleanups.push(() => hub.close());

    const createdUser = await call(hub, "POST", "/api/admin/users", {
      key: hub.adminKey,
      body: { email: "user@example.com", name: "User One", role: "person" },
    });
    const userKey = await acceptInvite(hub, createdUser.json.invite.url);

    // Drive the exact inline dashboard script against real Part A routes!
    const html = renderDashboardHtml();
    const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
    const viewEl = { id: "view", innerHTML: "", querySelectorAll: () => [] };
    const providersRootEl = { id: "providers-root", innerHTML: "" };
    const rootEl = { id: "app", innerHTML: "" };
    const toastEl = { id: "toast", textContent: "", classList: { add() {}, remove() {} } };
    const listeners: Record<string, ((ev: unknown) => void)[]> = {};
    const storage = new Map<string, string>([["helm-hub-key", hub.adminKey]]);
    let callbackUrlValue = "";
    let labelInputValue = "";

    const win: Record<string, unknown> = {
      location: { origin: "https://hub.test", hash: "#providers" },
      sessionStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) },
      localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
      navigator: { onLine: true, clipboard: { writeText: async () => {} } },
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (listeners[type] ??= []).push(fn); },
      history: { replaceState: () => {} },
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
      documentElement: { setAttribute() {}, removeAttribute() {} },
      getElementById: (id: string) => {
        if (id === "app") return rootEl;
        if (id === "view") return viewEl;
        if (id === "providers-root") return providersRootEl;
        if (id === "toast") return toastEl;
        return null;
      },
      querySelector: (sel: string) => {
        if (sel.includes("data-oauth-callback")) return { value: callbackUrlValue };
        if (sel.includes("data-oauth-label")) return { value: labelInputValue };
        return null;
      },
      querySelectorAll: () => [],
      addEventListener: (type: string, fn: (ev: unknown) => void) => { (listeners[type] ??= []).push(fn); },
    };

    vm.runInContext(script, vm.createContext(win));
    const flush = async () => { for (let i = 0; i < 18; i++) await new Promise((r) => setTimeout(r, 5)); };
    await flush();

    const click = async (dataset: Record<string, string>) => {
      const target = { dataset, closest: (sel: string) => (sel.includes("[data-act]") ? target : null) };
      for (const fn of listeners.click ?? []) fn({ target, preventDefault() {} });
      await flush();
    };
    const extractStateParam = (markup: string) => {
      const m = /state=([A-Za-z0-9._~%-]+)/.exec(markup);
      return m ? decodeURIComponent(m[1]!) : "";
    };

    // 1. Fresh Hub: 3 empty cards, no pool sentence yet.
    expect(viewEl.innerHTML).toContain("No Codex account yet.");
    expect(viewEl.innerHTML).not.toContain("New chats go to the account with the most room.");

    // 2. Add first Codex account (ana@example.com) through real OAuth start/complete.
    await click({ act: "prov-add-open", type: "codex", prov: "" });
    const state1 = extractStateParam(providersRootEl.innerHTML);
    expect(state1.length).toBeGreaterThan(5);
    callbackUrlValue = `http://localhost:1455/auth/callback?code=c1&state=${encodeURIComponent(state1)}`;
    labelInputValue = "Ana Codex";
    await click({ act: "oauth-complete", type: "codex" });
    expect(viewEl.innerHTML).toContain("Ana Codex");
    expect(viewEl.innerHTML).toContain("ana@example.com");
    expect(viewEl.innerHTML).not.toContain("New chats go to the account with the most room.");

    // 3. Add SECOND Codex account (ben@example.com) -> pool sentence appears ONCE at top!
    const codexProv = hub.store.getProviderBySlug("codex")!;
    await click({ act: "prov-add-open", type: "codex", prov: codexProv.id });
    const state2 = extractStateParam(providersRootEl.innerHTML);
    callbackUrlValue = `http://localhost:1455/auth/callback?code=c2&state=${encodeURIComponent(state2)}`;
    labelInputValue = "Ben Codex";
    await click({ act: "oauth-complete", type: "codex" });
    expect(viewEl.innerHTML).toContain("Ben Codex");
    expect(viewEl.innerHTML).toContain("ben@example.com");
    expect(viewEl.innerHTML.split("New chats go to the account with the most room. A chat stays with its account.").length - 1).toBe(1);

    // 4. Send real chats to /p/codex -> verify chats in 24 h + real byAccount usage analytics!
    const r1 = await call(hub, "POST", "/p/codex/v1/responses", {
      key: userKey,
      headers: { "x-helm-chat": "thr_chat_1" },
      body: { model: "gpt-5.3-codex", input: "hello 1" },
    });
    expect(r1.status).toBe(200);
    const r2 = await call(hub, "POST", "/p/codex/v1/responses", {
      key: userKey,
      headers: { "x-helm-chat": "thr_chat_2" },
      body: { model: "gpt-5.3-codex", input: "hello 2" },
    });
    expect(r2.status).toBe(200);

    await click({ act: "refresh" });
    expect(viewEl.innerHTML).toContain("1 chat in 24 h");

    const analytics = await call(hub, "GET", "/api/usage/analytics", { key: hub.adminKey });
    expect(analytics.status).toBe(200);
    expect(analytics.json.byAccount.length).toBe(2);
    const usageHtml = loadUsageDashboard().render(analytics.json, { total: 0, limit: 25, offset: 0, rows: [] }, { range: "30d", filters: {}, metric: "tokens", isAdmin: true });
    expect(usageHtml).toContain("Usage by account");
    expect(usageHtml).toContain("Ana Codex");
    expect(usageHtml).toContain("Ben Codex");

    // 5. Both Codex accounts hit 429 -> both rest -> dashboard shows Resting until HH:MM + Try again now + None ready!
    codexStatus = 429;
    const busy = await call(hub, "POST", "/p/codex/v1/responses", {
      key: userKey,
      headers: { "x-helm-chat": "thr_chat_3" },
      body: { model: "gpt-5.3-codex", input: "hello 3" },
    });
    expect(busy.status).toBe(429);
    await click({ act: "refresh" });
    expect(viewEl.innerHTML).toContain("None ready");
    expect(viewEl.innerHTML.match(/Resting until \d\d:\d\d/g)?.length).toBe(2);
    expect(viewEl.innerHTML).toContain("Try again now");

    // 6. Click "Try again now" on one resting account -> becomes Ready again!
    const accts = hub.store.listProviderAccounts(codexProv.id);
    await click({ act: "acct-clear-cooldown", prov: codexProv.id, acct: accts[0]!.id });
    expect(viewEl.innerHTML).toContain("1 ready");

    // 7. Remove one Codex account -> only 1 remains -> pool sentence hides again!
    await click({ act: "acct-remove-ask", key: `codex:${accts[1]!.id}` });
    expect(providersRootEl.innerHTML).toContain("Chats using this account will move to another Codex account.");
    await click({ act: "acct-delete", prov: codexProv.id, acct: accts[1]!.id, type: "codex", last: "0" });
    expect(hub.store.listProviderAccounts(codexProv.id)).toHaveLength(1);
    expect(viewEl.innerHTML).not.toContain("New chats go to the account with the most room.");
  });
});
