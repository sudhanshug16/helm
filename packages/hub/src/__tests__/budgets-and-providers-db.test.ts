import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HubBirdseyeUsageOverviewSchema,
  HubIdentitySchema,
  HubProviderAccountSummarySchema,
  HubProviderSlugSchema,
  HubProviderSummarySchema,
  HubProviderTypeSchema,
  HubUserBudgetStatusSchema,
  ProviderQuotaSnapshotSchema,
  hubProviderProtocol,
  isValidProviderSlug,
  type ProviderQuotaSnapshot,
} from "@helm/protocol";
import { getOAuthSessions, type HubContext } from "../context";
import { HUB_MIGRATIONS, HubStore, nextMonthStart, sanitizeProviderAccount, WINDOW_5H_MS, WINDOW_7D_MS } from "../db";
import { estimateCostUsd } from "../pricing";
import { birdseyeUsageOverview, usageAnalytics, usageLogs } from "../usage-analytics";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-v7-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function openMemoryStore(): HubStore {
  const store = new HubStore(":memory:");
  cleanups.push(() => store.close());
  return store;
}

const columns = (db: Database, table: string): string[] =>
  (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

const indexes = (db: Database): string[] =>
  (db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as { name: string }[]).map((r) => r.name);

describe("migration v6 -> v7: providers, accounts, and USD budgets", () => {
  test("upgrades an existing v6 database cleanly while preserving users and usage logs", () => {
    const path = join(tempDir(), "hub.db");
    const raw = new Database(path, { create: true });
    raw.exec("PRAGMA synchronous = OFF");
    for (const m of HUB_MIGRATIONS.filter((m) => m.version <= 6)) raw.exec(m.sql);
    raw.exec("PRAGMA user_version = 6");

    const ts = "2026-12-20T10:00:00.000Z";
    raw.run(
      `INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, monthly_token_limit, disabled, created_at, updated_at)
       VALUES ('usr_v6', 'legacy@example.com', 'Legacy', 'member', 'wh_legacy', '["anthropic"]', 50000, 0, ?, ?)`,
      [ts, ts],
    );
    raw.run(
      `INSERT INTO hub_usage_logs (id, user_id, kind, provider, model, requests, input_tokens, output_tokens, audio_seconds, estimated_cost_usd, created_at)
       VALUES ('use_v6', 'usr_v6', 'llm', 'anthropic', 'claude-sonnet-4-6', 1, 1000, 500, 0, 0.0105, ?)`,
      [ts],
    );
    raw.close();

    const store = new HubStore(path);
    cleanups.push(() => store.close());

    const version = (store.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    expect(version).toBe(HUB_MIGRATIONS.at(-1)!.version);
    expect(columns(store.raw, "hub_users")).toEqual(expect.arrayContaining(["limit_5h_usd", "limit_weekly_usd", "limit_monthly_usd"]));
    expect(columns(store.raw, "hub_usage_logs")).toContain("account_id");
    expect(columns(store.raw, "hub_providers")).toEqual(
      expect.arrayContaining(["id", "slug", "name", "type", "enabled", "config_json", "created_at", "updated_at"]),
    );
    expect(columns(store.raw, "hub_provider_accounts")).toEqual(
      expect.arrayContaining([
        "id",
        "provider_id",
        "label",
        "email",
        "account_id",
        "project_id",
        "plan_type",
        "access_token",
        "refresh_token",
        "id_token",
        "expires_at",
        "metadata_json",
        "quota_json",
        "quota_updated_at",
        "cooldown_until",
        "last_used_at",
        "last_error",
        "disabled",
      ]),
    );
    expect(indexes(store.raw)).toEqual(expect.arrayContaining(["idx_provider_accounts_provider", "idx_usage_logs_account"]));

    // Existing user & usage row preserved; new USD limits default to null and can be set & cleared.
    const user = store.getUser("usr_v6");
    expect(user).toMatchObject({
      id: "usr_v6",
      email: "legacy@example.com",
      monthlyTokenLimit: 50_000,
      limit5hUsd: null,
      limitWeeklyUsd: null,
      limitMonthlyUsd: null,
    });
    const updated = store.updateUser("usr_v6", { limit5hUsd: 15, limitWeeklyUsd: 100, limitMonthlyUsd: 300 });
    expect(updated).toMatchObject({ limit5hUsd: 15, limitWeeklyUsd: 100, limitMonthlyUsd: 300 });
    const cleared = store.updateUser("usr_v6", { limit5hUsd: null, name: "Legacy Updated" });
    expect(cleared).toMatchObject({ name: "Legacy Updated", limit5hUsd: null, limitWeeklyUsd: 100, limitMonthlyUsd: 300 });

    const legacyLog = store.raw.query("SELECT account_id, estimated_cost_usd FROM hub_usage_logs WHERE id = 'use_v6'").get() as {
      account_id: string | null;
      estimated_cost_usd: number;
    };
    expect(legacyLog).toEqual({ account_id: null, estimated_cost_usd: 0.0105 });
  });
});

describe("protocol schemas: providers, quotas, budgets, and identity compatibility", () => {
  test("validates provider types, slugs, and protocol mapping", () => {
    expect(HubProviderTypeSchema.options).toEqual(["claude", "codex", "antigravity", "openai_compatible"]);
    expect(hubProviderProtocol("claude")).toBe("anthropic");
    expect(hubProviderProtocol("codex")).toBe("openai-responses");
    expect(hubProviderProtocol("antigravity")).toBe("gemini");
    expect(hubProviderProtocol("openai_compatible")).toBe("openai");

    for (const valid of ["a", "claude", "codex-team_1", "0-provider", "a".repeat(64)]) {
      expect(isValidProviderSlug(valid)).toBe(true);
      expect(HubProviderSlugSchema.parse(valid)).toBe(valid);
    }
    for (const invalid of ["", "Claude", "-leading", "_leading", "has space", "a/b", "a.b", "a".repeat(65)]) {
      expect(isValidProviderSlug(invalid)).toBe(false);
      expect(() => HubProviderSlugSchema.parse(invalid)).toThrow();
    }
  });

  test("HubIdentitySchema accepts optional USD limits + budget", () => {
    const base = {
      hubId: "hub_1",
      userId: "usr_1",
      email: "a@example.com",
      name: "A",
      role: "member" as const,
      gitUserRepoUrl: "https://hub.test/git/users/usr_1.git",
      gitOrgRepoUrl: "https://hub.test/git/org/shared.git",
      allowedProviders: [],
      monthlyTokenLimit: null,
    };
    expect(HubIdentitySchema.parse(base)).toMatchObject({ userId: "usr_1" });
    const withBudgets = HubIdentitySchema.parse({
      ...base,
      limit5hUsd: 10,
      limitWeeklyUsd: 50,
      limitMonthlyUsd: 150,
      budget: {
        window5h: { spentUsd: 2.5, limitUsd: 10, remainingUsd: 7.5, utilizationPercent: 25, resetAt: "2026-12-26T15:00:00.000Z" },
        windowWeekly: { spentUsd: 12, limitUsd: 50, remainingUsd: 38, utilizationPercent: 24, resetAt: "2026-12-30T10:00:00.000Z" },
      },
    });
    expect(withBudgets.limit5hUsd).toBe(10);
    expect(withBudgets.budget?.window5h.remainingUsd).toBe(7.5);
  });
});

describe("provider CRUD, account upsert, quota updates, and secret sanitization", () => {
  test("provider lifecycle, slug validation, secret-free configSummary, and cascade delete", () => {
    const store = openMemoryStore();

    expect(() => store.createProvider({ slug: "Bad Slug!", name: "Bad", type: "openai_compatible" })).toThrow();

    const claude = store.createProvider({ slug: "claude", name: "Claude", type: "claude" });
    expect(claude.id.startsWith("prv_")).toBe(true);
    expect(store.getProvider(claude.id)?.slug).toBe("claude");
    expect(store.getProvider("claude")?.id).toBe(claude.id);
    expect(store.getProviderBySlug("claude")?.id).toBe(claude.id);

    const compat = store.createProvider({
      slug: "openrouter-compat",
      name: "OpenRouter",
      type: "openai_compatible",
      config: {
        baseUrl: "https://openrouter.ai/api/v1",
        apiKey: "sk-or-super-secret-value",
        headers: { "X-Custom-Secret": "header-secret-123" },
        models: ["anthropic/claude-sonnet-4-6", "openai/gpt-5.3-codex"],
      },
    });
    expect(compat.id.startsWith("prv_")).toBe(true);
    const agy = store.createProvider({
      slug: "antigravity",
      name: "Antigravity",
      type: "antigravity",
      config: { clientVariant: "unified" },
    });

    expect(store.listProviders().map((p) => p.slug).sort()).toEqual(["antigravity", "claude", "openrouter-compat"]);

    // Updating models/name preserves existing apiKey when omitted.
    const updatedCompat = store.updateProvider("openrouter-compat", {
      name: "OpenRouter Prod",
      config: { models: ["openai/gpt-5.2"] },
    });
    expect(updatedCompat?.name).toBe("OpenRouter Prod");
    expect(updatedCompat?.config.apiKey).toBe("sk-or-super-secret-value");
    expect(updatedCompat?.config.models).toEqual(["openai/gpt-5.2"]);
    expect(() => store.updateProvider("openrouter-compat", { slug: "INVALID" })).toThrow();

    // Summarize never leaks apiKey or custom header secrets.
    const compatSummary = HubProviderSummarySchema.parse(store.summarizeProvider(updatedCompat!, "https://hub.test/", true));
    expect(compatSummary).toMatchObject({
      slug: "openrouter-compat",
      endpointUrl: "https://hub.test/p/openrouter-compat",
      protocol: "openai",
      models: ["openai/gpt-5.2"],
      configSummary: {
        baseUrl: "https://openrouter.ai/api/v1",
        hasApiKey: true,
        models: ["openai/gpt-5.2"],
      },
      accountCount: 0,
      activeAccountCount: 0,
      accounts: [],
    });
    const compatJson = JSON.stringify(compatSummary);
    expect(compatJson).not.toContain("sk-or-super-secret-value");
    expect(compatJson).not.toContain("header-secret-123");

    const agySummary = HubProviderSummarySchema.parse(store.summarizeProvider(agy, "https://hub.test"));
    expect(agySummary).toMatchObject({
      endpointUrl: "https://hub.test/p/antigravity",
      protocol: "gemini",
      configSummary: { clientVariant: "unified" },
    });
    expect(agySummary.accounts).toBeUndefined();

    // Deleting a provider cascades to its accounts.
    const acc = store.createProviderAccount({
      providerId: claude.id,
      label: "seat-1",
      email: "seat1@example.com",
      accessToken: "at_secret",
    });
    expect(store.getProviderAccount(acc.id)).not.toBeNull();
    expect(store.deleteProvider("claude")).toBe(true);
    expect(store.getProvider("claude-team")).toBeNull();
    expect(store.getProviderAccount(acc.id)).toBeNull();
    expect(store.deleteProvider("missing")).toBe(false);
  });

  test("account upsert, token rotation, quota snapshots, error/cooldown tracking, LRU selection, and sanitization", () => {
    const store = openMemoryStore();
    const codex = store.createProvider({ slug: "codex-main", name: "Codex", type: "codex" });
    const claude = store.createProvider({ slug: "claude-main", name: "Claude", type: "claude" });

    // Initial upsert creates account.
    const first = store.upsertProviderAccount({
      providerId: codex.id,
      label: "Team Seat A",
      email: "SeatA@Example.com",
      accountId: "acct_openai_1",
      planType: "pro",
      accessToken: "at_initial_secret",
      refreshToken: "rt_initial_secret",
      idToken: "id_initial_secret",
      expiresAt: "2026-12-26T12:00:00.000Z",
      metadata: { orgId: "org_1", internalSecret: "meta_secret" },
    });
    expect(first.id.startsWith("acc_")).toBe(true);

    // Record error + cooldown, then re-auth via upsert matching by email (case-insensitive) -> updates in place & clears error/cooldown.
    store.markProviderAccountError(first.id, "429 rate limited", "2099-01-01T00:00:00.000Z");
    expect(store.getProviderAccount(first.id)).toMatchObject({
      lastError: "429 rate limited",
      cooldownUntil: "2099-01-01T00:00:00.000Z",
    });

    const reauthed = store.upsertProviderAccount({
      providerId: codex.id,
      email: "seata@example.com",
      accessToken: "at_reauthed_secret",
      expiresAt: "2026-12-26T18:00:00.000Z",
      metadata: { refreshed: true },
    });
    expect(reauthed.id).toBe(first.id);
    expect(store.listProviderAccounts(codex.id)).toHaveLength(1);
    expect(reauthed).toMatchObject({
      label: "Team Seat A",
      accountId: "acct_openai_1",
      accessToken: "at_reauthed_secret",
      refreshToken: "rt_initial_secret", // preserved when omitted on re-auth
      lastError: null,
      cooldownUntil: null,
      metadata: { orgId: "org_1", internalSecret: "meta_secret", refreshed: true },
    });

    // Same workspace accountId with a DIFFERENT email is a second seat (e.g. ChatGPT Team), never overwrites the first.
    const secondSeatSameWorkspace = store.upsertProviderAccount({
      providerId: codex.id,
      accountId: "acct_openai_1",
      email: "seatb@example.com",
      accessToken: "at_seatb_secret",
      refreshToken: "rt_seatb_secret",
    });
    expect(secondSeatSameWorkspace.id).not.toBe(first.id);
    expect(store.listProviderAccounts(codex.id)).toHaveLength(2);
    store.deleteProviderAccount(secondSeatSameWorkspace.id);

    // Same accountId + same email (case-insensitive) updates the same record.
    const byAcctId = store.upsertProviderAccount({
      providerId: codex.id,
      accountId: "acct_openai_1",
      email: "SEATA@example.com",
      accessToken: "at_v3_secret",
      refreshToken: "rt_v3_secret",
    });
    expect(byAcctId.id).toBe(first.id);
    expect(byAcctId.refreshToken).toBe("rt_v3_secret");

    // Same email under a DIFFERENT provider creates a separate account.
    const otherProviderAcc = store.upsertProviderAccount({
      providerId: claude.id,
      email: "renamed@example.com",
      accessToken: "at_claude_secret",
    });
    expect(otherProviderAcc.id).not.toBe(first.id);

    // Token rotation update.
    const rotated = store.updateProviderAccountTokens(first.id, {
      accessToken: "at_rotated_secret",
      refreshToken: "rt_rotated_secret",
      expiresAt: "2026-12-27T00:00:00.000Z",
    });
    expect(rotated).toMatchObject({
      accessToken: "at_rotated_secret",
      refreshToken: "rt_rotated_secret",
      expiresAt: "2026-12-27T00:00:00.000Z",
    });

    // Quota snapshot update.
    const quota: ProviderQuotaSnapshot = ProviderQuotaSnapshotSchema.parse({
      planType: "team",
      status: "ok",
      windows: [
        { name: "5h", label: "5-hour", usedPercent: 42, remainingPercent: 58, resetAt: "2026-12-26T16:00:00.000Z", windowSeconds: 18_000 },
        { name: "7d", label: "Weekly", usedPercent: 18, remainingPercent: 82, resetAt: "2026-12-31T00:00:00.000Z", windowSeconds: 604_800 },
      ],
      credits: { hasCredits: true, unlimited: false, balance: 25.5 },
      fetchedAt: "2026-12-26T11:00:00.000Z",
      source: "poll",
    });
    const withQuota = store.updateProviderAccountQuota(first.id, quota);
    expect(withQuota?.quota).toEqual(quota);
    expect(withQuota?.quotaUpdatedAt).toBe("2026-12-26T11:00:00.000Z");
    expect(withQuota?.planType).toBe("team");

    // Second & third accounts to test activeAccountCount + LRU ordering.
    const second = store.createProviderAccount({
      providerId: codex.id,
      label: "Seat B",
      email: "seatb@example.com",
      accessToken: "at_b_secret",
    });
    const third = store.createProviderAccount({
      providerId: codex.id,
      label: "Seat C",
      email: "seatc@example.com",
      accessToken: "at_c_secret",
    });
    store.updateProviderAccount(third.id, { disabled: true, label: "Seat C (disabled)" });
    expect(store.getProviderAccount(third.id)).toMatchObject({ disabled: true, label: "Seat C (disabled)" });

    const now = new Date("2026-12-26T12:00:00.000Z");
    store.markProviderAccountUsed(first.id, "2026-12-26T11:50:00.000Z");
    // Second was never used -> comes first in LRU order; third is disabled -> excluded.
    expect(store.selectAvailableProviderAccounts(codex.id, now).map((a) => a.id)).toEqual([second.id, first.id]);

    // Put second into future cooldown -> only first is active; once cooldown expires both are active.
    store.markProviderAccountError(second.id, "429", "2026-12-26T12:05:00.000Z");
    expect(store.summarizeProvider(codex, "https://hub.test", false, now)).toMatchObject({
      accountCount: 3,
      activeAccountCount: 1,
    });
    // Error without cooldownUntil preserves existing cooldown.
    store.markProviderAccountError(second.id, "upstream 503");
    expect(store.getProviderAccount(second.id)?.cooldownUntil).toBe("2026-12-26T12:05:00.000Z");

    const afterCooldown = new Date("2026-12-26T12:06:00.000Z");
    expect(store.summarizeProvider(codex, "https://hub.test", false, afterCooldown)).toMatchObject({
      accountCount: 3,
      activeAccountCount: 2,
    });

    // Sanitization MUST NOT expose any secret tokens or metadata.
    const summary = HubProviderSummarySchema.parse(store.summarizeProvider(codex, "https://hub.test", true, afterCooldown));
    const sanitized = HubProviderAccountSummarySchema.parse(sanitizeProviderAccount(withQuota!));
    expect(store.sanitizeProviderAccount(withQuota!)).toEqual(sanitized);
    const serialized = JSON.stringify({ summary, sanitized });
    for (const secret of ["at_rotated_secret", "rt_rotated_secret", "id_initial_secret", "meta_secret", "at_b_secret", "at_c_secret"]) {
      expect(serialized).not.toContain(secret);
    }

    expect(store.deleteProviderAccount(third.id)).toBe(true);
    expect(store.listProviderAccounts(codex.id)).toHaveLength(2);
  });
});

describe("rolling USD budgets (5h, 7d, monthly) and exact resetAt / retryAfterSeconds", () => {
  test("enforces 5h rolling window, ignores $0 error rows for resetAt, and unblocks as oldest spend ages out", () => {
    const store = openMemoryStore();
    const user = store.createUser({
      email: "dev@example.com",
      name: "Dev",
      role: "member",
      allowedProviders: [],
      monthlyTokenLimit: 1_000_000,
      limit5hUsd: 10,
      limitWeeklyUsd: 100,
      limitMonthlyUsd: 300,
    });

    const t0 = Date.parse("2026-12-26T12:00:00.000Z");
    const iso = (offsetMs: number) => new Date(t0 + offsetMs).toISOString();

    // No spend yet -> allowed, resetAt null for rolling windows.
    const emptyCheck = store.checkUserRollingBudget(user, new Date(t0));
    expect(emptyCheck.allowed).toBe(true);
    expect(HubUserBudgetStatusSchema.parse(emptyCheck.status)).toMatchObject({
      window5h: { spentUsd: 0, limitUsd: 10, remainingUsd: 10, utilizationPercent: 0, resetAt: null },
      windowWeekly: { spentUsd: 0, limitUsd: 100, remainingUsd: 100, utilizationPercent: 0, resetAt: null },
      windowMonthlyUsd: { spentUsd: 0, limitUsd: 300, remainingUsd: 300, utilizationPercent: 0, resetAt: nextMonthStart(new Date(t0)) },
      monthlyTokens: { used: 0, limit: 1_000_000 },
    });

    // Insert a $0 failed request at t0 - 4h55m (must NOT shift resetAt!),
    // $4 billable request at t0 - 4h, and $6 billable request at t0 - 1h.
    store.logUsage({
      userId: user.id,
      kind: "llm",
      provider: "claude",
      model: "claude-sonnet-4-6",
      inputTokens: 0,
      outputTokens: 0,
      audioSeconds: 0,
      estimatedCostUsd: 0,
      statusCode: 502,
      createdAt: iso(-(4 * 3600_000 + 55 * 60_000)),
    });
    const firstBillableAt = iso(-4 * 3600_000);
    const secondBillableAt = iso(-1 * 3600_000);
    store.logUsage({
      userId: user.id,
      kind: "llm",
      provider: "claude",
      model: "claude-opus-4-6",
      inputTokens: 200_000,
      outputTokens: 120_000,
      audioSeconds: 0,
      estimatedCostUsd: 4,
      createdAt: firstBillableAt,
    });
    store.logUsage({
      userId: user.id,
      kind: "llm",
      provider: "codex",
      model: "gpt-5.3-codex",
      inputTokens: 300_000,
      outputTokens: 200_000,
      audioSeconds: 0,
      estimatedCostUsd: 6,
      createdAt: secondBillableAt,
    });

    // At t0: $10 spent >= $10 5h limit -> blocked! resetAt = firstBillableAt + 5h = t0 + 1h, retryAfterSeconds = 3600.
    const blocked = store.checkUserRollingBudget(user, new Date(t0));
    expect(blocked.allowed).toBe(false);
    if (!blocked.allowed) {
      expect(blocked.window).toBe("5h");
      expect(blocked.spentUsd).toBe(10);
      expect(blocked.limitUsd).toBe(10);
      expect(blocked.resetAt).toBe(new Date(Date.parse(firstBillableAt) + WINDOW_5H_MS).toISOString());
      expect(blocked.resetAt).toBe(iso(1 * 3600_000));
      expect(blocked.retryAfterSeconds).toBe(3600);
    }

    // 30 minutes later: retryAfterSeconds shrinks cleanly to 1800.
    const halfHourLater = store.checkUserRollingBudget(user, new Date(t0 + 30 * 60_000));
    expect(halfHourLater.allowed).toBe(false);
    if (!halfHourLater.allowed) {
      expect(halfHourLater.retryAfterSeconds).toBe(1800);
    }

    // 1 hour + 1 second later: firstBillableAt ($4) aged out of the 5h rolling window!
    // Remaining 5h spend is $6 (< $10 limit), resetAt advances to secondBillableAt + 5h = t0 + 4h.
    const agedOut = store.checkUserRollingBudget(user, new Date(t0 + 3600_000 + 1000));
    expect(agedOut.allowed).toBe(true);
    expect(agedOut.status.window5h).toEqual({
      spentUsd: 6,
      limitUsd: 10,
      remainingUsd: 4,
      utilizationPercent: 60,
      resetAt: new Date(Date.parse(secondBillableAt) + WINDOW_5H_MS).toISOString(),
    });
    // Weekly window still includes both $4 and $6 ($10 total).
    expect(agedOut.status.windowWeekly).toMatchObject({
      spentUsd: 10,
      limitUsd: 100,
      remainingUsd: 90,
      utilizationPercent: 10,
      resetAt: new Date(Date.parse(firstBillableAt) + WINDOW_7D_MS).toISOString(),
    });
  });

  test("enforces 7d weekly rolling window and calendar monthly USD window independently", () => {
    const store = openMemoryStore();
    const user = store.createUser({
      email: "heavy@example.com",
      name: "Heavy",
      role: "member",
      allowedProviders: [],
      monthlyTokenLimit: null,
      limit5hUsd: 20,
      limitWeeklyUsd: 50,
      limitMonthlyUsd: 60,
    });

    const now = new Date("2026-12-26T12:00:00.000Z");
    const dayAgo = (days: number) => new Date(now.getTime() - days * 86_400_000).toISOString();

    // $30 spent 5 days ago + $20 spent 2 days ago = $50 in 7d window (0 in 5h window!).
    const oldest7d = dayAgo(5);
    store.logUsage({
      userId: user.id,
      kind: "llm",
      provider: "claude",
      model: "claude-opus-4-6",
      inputTokens: 1000,
      outputTokens: 500,
      audioSeconds: 0,
      estimatedCostUsd: 30,
      createdAt: oldest7d,
    });
    store.logUsage({
      userId: user.id,
      kind: "llm",
      provider: "codex",
      model: "gpt-5.2",
      inputTokens: 1000,
      outputTokens: 500,
      audioSeconds: 0,
      estimatedCostUsd: 20,
      createdAt: dayAgo(2),
    });

    const weeklyBlocked = store.checkUserRollingBudget(user, now);
    expect(weeklyBlocked.allowed).toBe(false);
    if (!weeklyBlocked.allowed) {
      expect(weeklyBlocked.window).toBe("7d");
      expect(weeklyBlocked.spentUsd).toBe(50);
      expect(weeklyBlocked.limitUsd).toBe(50);
      expect(weeklyBlocked.resetAt).toBe(new Date(Date.parse(oldest7d) + WINDOW_7D_MS).toISOString());
      expect(weeklyBlocked.retryAfterSeconds).toBe(2 * 86_400);
    }

    // Add $15 from 10 days ago (same month Dec 16, outside 7d) and raise weekly limit -> hits monthly_usd ($65 >= $60).
    store.logUsage({
      userId: user.id,
      kind: "llm",
      provider: "antigravity",
      model: "gemini-3-pro",
      inputTokens: 1000,
      outputTokens: 500,
      audioSeconds: 0,
      estimatedCostUsd: 15,
      createdAt: dayAgo(10),
    });
    const raisedWeekly = store.updateUser(user.id, { limitWeeklyUsd: 100 })!;
    const monthlyBlocked = store.checkUserRollingBudget(raisedWeekly, now);
    expect(monthlyBlocked.allowed).toBe(false);
    if (!monthlyBlocked.allowed) {
      expect(monthlyBlocked.window).toBe("monthly_usd");
      expect(monthlyBlocked.spentUsd).toBe(65);
      expect(monthlyBlocked.limitUsd).toBe(60);
      expect(monthlyBlocked.resetAt).toBe("2027-01-01T00:00:00.000Z");
      expect(monthlyBlocked.retryAfterSeconds).toBeGreaterThan(0);
    }

    // Zero USD limit blocks immediately.
    const zeroUser = store.updateUser(user.id, { limit5hUsd: 0 })!;
    const zeroBlocked = store.checkUserRollingBudget(zeroUser, now);
    expect(zeroBlocked.allowed).toBe(false);
    if (!zeroBlocked.allowed) {
      expect(zeroBlocked.window).toBe("5h");
      expect(zeroBlocked.retryAfterSeconds).toBe(0);
    }
  });
});

describe("birdseyeUsageOverview + account_id usage logs", () => {
  test("includes zero-usage users, live 5h/weekly budgets, token splits, provider splits, and totals", () => {
    const store = openMemoryStore();
    const now = new Date("2026-12-26T12:00:00.000Z");
    const at = (msAgo: number) => new Date(now.getTime() - msAgo).toISOString();

    const alice = store.createUser({
      email: "alice@example.com",
      name: "Alice",
      role: "admin",
      allowedProviders: [],
      monthlyTokenLimit: 500_000,
      limit5hUsd: 25,
      limitWeeklyUsd: 100,
    });
    const bob = store.createUser({
      email: "bob@example.com",
      name: "Bob",
      role: "member",
      allowedProviders: [],
      monthlyTokenLimit: null,
      limit5hUsd: 5,
      limitWeeklyUsd: 20,
    });
    const carol = store.createUser({
      email: "carol@example.com",
      name: "Carol",
      role: "member",
      allowedProviders: [],
      monthlyTokenLimit: null,
      limit5hUsd: 10,
      limitWeeklyUsd: 40,
    });

    const claudeProv = store.createProvider({ slug: "claude", name: "Claude", type: "claude" });
    const claudeAcc = store.createProviderAccount({ providerId: claudeProv.id, email: "team@example.com", accessToken: "at_1" });

    // Alice: 2 requests in last 5h (claude + codex), plus 1 old request 45 days ago (outside 30d window).
    store.logUsage({
      userId: alice.id,
      kind: "llm",
      provider: "claude",
      model: "claude-opus-4-6",
      accountId: claudeAcc.id,
      inputTokens: 10_000,
      outputTokens: 2_000,
      cacheReadTokens: 6_000,
      cacheWriteTokens: 1_000,
      reasoningTokens: 500,
      audioSeconds: 0,
      estimatedCostUsd: 1.5,
      createdAt: at(1 * 3600_000),
    });
    store.logUsage({
      userId: alice.id,
      kind: "llm",
      provider: "codex",
      model: "gpt-5.3-codex",
      inputTokens: 4_000,
      outputTokens: 1_000,
      cacheReadTokens: 2_000,
      reasoningTokens: 300,
      audioSeconds: 0,
      estimatedCostUsd: 0.5,
      createdAt: at(2 * 3600_000),
    });
    store.logUsage({
      userId: alice.id,
      kind: "llm",
      provider: "claude",
      model: "claude-sonnet-4-6",
      inputTokens: 50_000,
      outputTokens: 5_000,
      audioSeconds: 0,
      estimatedCostUsd: 9.0,
      createdAt: at(45 * 86_400_000),
    });

    // Bob: 1 successful antigravity request 3 days ago + 1 error request 1h ago.
    store.logUsage({
      userId: bob.id,
      kind: "llm",
      provider: "antigravity",
      model: "gemini-2.5-pro",
      inputTokens: 5_000,
      outputTokens: 500,
      cacheReadTokens: 1_000,
      reasoningTokens: 100,
      audioSeconds: 0,
      estimatedCostUsd: 0.75,
      createdAt: at(3 * 86_400_000),
    });
    store.logUsage({
      userId: bob.id,
      kind: "llm",
      provider: "antigravity",
      model: "gemini-2.5-pro",
      inputTokens: 0,
      outputTokens: 0,
      audioSeconds: 0,
      estimatedCostUsd: 0,
      statusCode: 429,
      createdAt: at(1 * 3600_000),
    });

    // Carol: 0 usage!
    const overview = HubBirdseyeUsageOverviewSchema.parse(store.birdseyeUsageOverview({ days: 30, now }));
    expect(birdseyeUsageOverview(store.raw, { days: 30, now })).toEqual(overview);

    expect(overview.days).toBe(30);
    expect(overview.users.map((u) => u.userName)).toEqual(["Alice", "Bob", "Carol"]);
    expect(overview.totals).toEqual({
      users: 3,
      activeUsers: 2,
      requests: 4,
      errors: 1,
      inputTokens: 19_000,
      outputTokens: 3_500,
      cacheReadTokens: 9_000,
      cacheWriteTokens: 1_000,
      reasoningTokens: 900,
      totalTokens: 22_500,
      costUsd: 2.75,
      spent5hUsd: 2.0,
      spentWeeklyUsd: 2.75,
    });
    expect(overview.byProvider.map((p) => [p.provider, p.costUsd, p.totalTokens])).toEqual([
      ["claude", 1.5, 12_000],
      ["antigravity", 0.75, 5_500],
      ["codex", 0.5, 5_000],
    ]);

    const aliceRow = overview.users[0]!;
    expect(aliceRow).toMatchObject({
      userId: alice.id,
      requests: 2,
      errors: 0,
      inputTokens: 14_000,
      outputTokens: 3_000,
      cacheReadTokens: 8_000,
      cacheWriteTokens: 1_000,
      reasoningTokens: 800,
      totalTokens: 17_000,
      costUsd: 2.0,
      budget: {
        window5h: { spentUsd: 2.0, limitUsd: 25, remainingUsd: 23, utilizationPercent: 8, resetAt: new Date(Date.parse(at(2 * 3600_000)) + WINDOW_5H_MS).toISOString() },
        windowWeekly: { spentUsd: 2.0, limitUsd: 100, remainingUsd: 98, utilizationPercent: 2 },
      },
    });
    expect(aliceRow.byProvider.map((p) => p.provider)).toEqual(["claude", "codex"]);

    const carolRow = overview.users[2]!;
    expect(carolRow).toMatchObject({
      userId: carol.id,
      requests: 0,
      totalTokens: 0,
      costUsd: 0,
      lastUsedAt: null,
      byProvider: [],
      budget: {
        window5h: { spentUsd: 0, limitUsd: 10, remainingUsd: 10, utilizationPercent: 0, resetAt: null },
        windowWeekly: { spentUsd: 0, limitUsd: 40, remainingUsd: 40, utilizationPercent: 0, resetAt: null },
      },
    });

    // Verify accountId and USD limits surface in usageLogs / usageAnalytics too.
    const logs = usageLogs(store.raw, { since: at(30 * 86_400_000), until: now.toISOString() }, 10, 0);
    expect(logs.rows.find((r) => r.provider === "claude")?.accountId).toBe(claudeAcc.id);
    const analytics = usageAnalytics(store.raw, { since: at(30 * 86_400_000), until: now.toISOString() });
    expect(analytics.byUser.find((u) => u.userId === alice.id)).toMatchObject({
      limit5hUsd: 25,
      limitWeeklyUsd: 100,
      limitMonthlyUsd: null,
    });
  });
});

describe("pricing: modern Claude, OpenAI/Codex, and Gemini/Antigravity models", () => {
  test("estimates accurate list costs across all 3 subscriptions and custom provider slugs", () => {
    const oneM = { inputTokens: 1_000_000, outputTokens: 1_000_000, audioSeconds: 0 };

    // Claude 4.5/4.6
    expect(estimateCostUsd({ provider: "claude", model: "claude-opus-4-6", ...oneM })).toBe(30);
    expect(estimateCostUsd({ provider: "claude", model: "claude-sonnet-4-6", ...oneM })).toBe(18);
    expect(estimateCostUsd({ provider: "claude", model: "claude-haiku-4-5", ...oneM })).toBe(6);
    // Claude cache write surcharge applies for provider: "claude" too.
    expect(
      estimateCostUsd({
        provider: "claude",
        model: "claude-sonnet-4-6",
        inputTokens: 1_000_000,
        cacheWriteTokens: 1_000_000,
        outputTokens: 0,
        audioSeconds: 0,
      }),
    ).toBeCloseTo(3 * 1.25, 8);

    // OpenAI / Codex
    expect(estimateCostUsd({ provider: "codex", model: "gpt-5", ...oneM })).toBe(11.25);
    expect(estimateCostUsd({ provider: "codex", model: "gpt-5.1", ...oneM })).toBe(11.25);
    expect(estimateCostUsd({ provider: "codex", model: "gpt-5.2", ...oneM })).toBe(15.75);
    expect(estimateCostUsd({ provider: "codex", model: "gpt-5.3-codex", ...oneM })).toBe(15.75);
    expect(estimateCostUsd({ provider: "openai", model: "o3", ...oneM })).toBe(10);
    expect(estimateCostUsd({ provider: "openai", model: "o4-mini", ...oneM })).toBe(5.5);

    // Gemini / Antigravity
    expect(estimateCostUsd({ provider: "antigravity", model: "gemini-2.5-pro", ...oneM })).toBe(11.25);
    expect(estimateCostUsd({ provider: "antigravity", model: "gemini-2.5-flash", ...oneM })).toBe(2.8);
    expect(estimateCostUsd({ provider: "antigravity", model: "gemini-3-pro-preview", ...oneM })).toBe(14);
    expect(estimateCostUsd({ provider: "antigravity", model: "gemini-3-flash", ...oneM })).toBe(3.5);
    expect(estimateCostUsd({ provider: "antigravity", model: "gemini-3-experimental", ...oneM })).toBe(11.25);

    // Unknown model with custom provider slug falls back cleanly without throwing.
    expect(estimateCostUsd({ provider: "my-custom-vllm", model: "some-unknown-model", ...oneM })).toBeGreaterThan(0);
  });
});

describe("context: OAuth session store helper", () => {
  test("lazily initializes oauthSessions and prunes expired entries", () => {
    const ctx = {} as HubContext;
    const now = 1_700_000_000_000;
    const sessions = getOAuthSessions(ctx, now);
    sessions.set("expired", {
      sessionId: "expired",
      providerId: "prv_1",
      providerSlug: "claude",
      providerType: "claude",
      state: "s1",
      codeVerifier: "v1",
      redirectUri: "http://localhost:54545/callback",
      callbackPort: 54545,
      callbackPath: "/callback",
      authorizeUrl: "https://claude.ai/oauth/authorize",
      createdAt: now - 600_000,
      expiresAt: now - 1,
    });
    sessions.set("live", {
      sessionId: "live",
      providerId: "prv_1",
      providerSlug: "claude",
      providerType: "claude",
      state: "s2",
      codeVerifier: "v2",
      redirectUri: "http://localhost:54545/callback",
      callbackPort: 54545,
      callbackPath: "/callback",
      authorizeUrl: "https://claude.ai/oauth/authorize",
      createdAt: now,
      expiresAt: now + 600_000,
    });

    const active = getOAuthSessions(ctx, now);
    expect(active.has("expired")).toBe(false);
    expect(active.has("live")).toBe(true);
  });
});
