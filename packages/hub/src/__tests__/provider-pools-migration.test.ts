import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HubProviderAccountSummarySchema } from "@helm/protocol";
import { HUB_MIGRATIONS, HubStore, sanitizeProviderAccount } from "../db";

const tempDirs: string[] = [];

function makeTempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "helm-hub-m23-"));
  tempDirs.push(dir);
  return join(dir, "hub.db");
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

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe("Migration 23: one pool per provider", () => {
  test("merges DB 22 pooled providers without losing accounts, tokens, quotas, usage, or user permissions", () => {
    const dbPath = makeTempDb();
    const raw = buildDbAtVersion22(dbPath);

    // Two users with different allowed_providers_json lists referencing old slugs.
    raw.exec(`
      INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, created_at, updated_at)
      VALUES
        ('usr_ana', 'ana@example.com', 'Ana', 'person', 'wt_ana', '["codex-work","p:agy-unified","custom-vllm","codex-personal"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('usr_ben', 'ben@example.com', 'Ben', 'person', 'wt_ben', '["claude-team","llm:agy-consumer"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
    `);

    // 1. Two Codex connections (plus a third disabled one):
    //    - codex-work (oldest, enabled, models ["gpt-5.3-codex", "gpt-5.2"])
    //    - codex-personal (newer, enabled, models ["gpt-5.2", "o3"])
    //    - codex-paused (disabled -> its account must become disabled, never silently on)
    raw.exec(`
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_codex_1', 'codex-work', 'Work Codex', 'codex', 1, '{"models":["gpt-5.3-codex","gpt-5.2"]}', '2026-01-01T10:00:00.000Z', '2026-01-01T10:00:00.000Z'),
        ('prv_codex_2', 'codex-personal', 'ana@example.com', 'codex', 1, '{"models":["gpt-5.2","o3"],"firstKind":"api_key"}', '2026-01-02T10:00:00.000Z', '2026-01-02T10:00:00.000Z'),
        ('prv_codex_3', 'codex-paused', 'Paused Codex', 'codex', 0, '{}', '2026-01-03T10:00:00.000Z', '2026-01-03T10:00:00.000Z');
    `);

    // Codex accounts:
    // - acc_cx_a: empty label -> should inherit "Work Codex" (says more than email)
    // - acc_cx_dup_old: duplicate of acc_cx_dup_new (older working sign-in), has usage logs
    // - acc_cx_dup_new: newer working sign-in for same account_id, empty label on connection named equal to email -> label stays "" (or gets fallback from loser if any)
    // - acc_cx_paused: enabled=1 on a disabled provider -> MUST become disabled=1
    const quotaOld = JSON.stringify({
      windows: [{ name: "primary", usedPercent: 10, remainingPercent: 90 }],
      fetchedAt: "2026-02-01T10:00:00.000Z",
      source: "poll",
    });
    const quotaNew = JSON.stringify({
      windows: [{ name: "primary", usedPercent: 25, remainingPercent: 75 }],
      fetchedAt: "2026-02-02T10:00:00.000Z",
      source: "poll",
    });

    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, account_id, project_id, plan_type,
           access_token, refresh_token, expires_at, metadata_json, quota_json, quota_updated_at,
           last_used_at, last_error, disabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "acc_cx_a", "prv_codex_1", "subscription", "", "worker@example.com", "acct_worker", null, "pro",
        "at_worker", "rt_worker", "2027-01-01T00:00:00.000Z", "{}", quotaOld, "2026-02-01T10:00:00.000Z",
        "2026-02-01T09:00:00.000Z", null, 0, "2026-01-01T10:05:00.000Z", "2026-01-01T10:05:00.000Z",
      );
    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, account_id, project_id, plan_type,
           access_token, refresh_token, expires_at, metadata_json, quota_json, quota_updated_at,
           last_used_at, last_error, disabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "acc_cx_dup_old", "prv_codex_1", "subscription", "", "ana@example.com", "acct_dup", null, "plus",
        "at_dup_old", "rt_dup_old", "2026-03-01T00:00:00.000Z", "{}", quotaOld, "2026-02-01T10:00:00.000Z",
        "2026-02-01T11:00:00.000Z", null, 0, "2026-01-01T10:10:00.000Z", "2026-01-01T10:10:00.000Z",
      );
    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, account_id, project_id, plan_type,
           access_token, refresh_token, expires_at, metadata_json, quota_json, quota_updated_at,
           last_used_at, last_error, disabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "acc_cx_dup_new", "prv_codex_2", "subscription", "", "ANA@example.com", "acct_dup", null, "pro",
        "at_dup_new", "rt_dup_new", "2027-06-01T00:00:00.000Z", "{}", quotaNew, "2026-02-02T10:00:00.000Z",
        "2026-02-01T08:00:00.000Z", null, 0, "2026-01-02T10:10:00.000Z", "2026-02-02T10:00:00.000Z",
      );
    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, account_id, project_id, plan_type,
           access_token, refresh_token, expires_at, metadata_json, quota_json, quota_updated_at,
           last_used_at, last_error, disabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "acc_cx_paused", "prv_codex_3", "subscription", "Dormant", "dormant@example.com", "acct_dormant", null, "plus",
        "at_dormant", "rt_dormant", "2027-01-01T00:00:00.000Z", "{}", null, null,
        null, null, 0, "2026-01-03T10:05:00.000Z", "2026-01-03T10:05:00.000Z",
      );

    // 2. Two Antigravity connections with DIFFERENT OAuth clients:
    raw.exec(`
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_agy_1', 'agy-consumer', 'Consumer Agy', 'antigravity', 1, '{"clientVariant":"consumer","oauthClientId":"cid-consumer","oauthClientSecret":"csec-consumer-secret"}', '2026-01-01T11:00:00.000Z', '2026-01-01T11:00:00.000Z'),
        ('prv_agy_2', 'agy-unified', 'Unified Agy', 'antigravity', 1, '{"clientVariant":"unified","oauthClientId":"cid-unified","oauthClientSecret":"csec-unified-secret"}', '2026-01-02T11:00:00.000Z', '2026-01-02T11:00:00.000Z');
    `);
    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, account_id, project_id, plan_type,
           access_token, refresh_token, metadata_json, disabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("acc_agy_1", "prv_agy_1", "subscription", "", "g1@example.com", "gid_1", "proj_1", "free", "at_g1", "rt_g1", "{}", 0, "2026-01-01T11:05:00.000Z", "2026-01-01T11:05:00.000Z");
    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, account_id, project_id, plan_type,
           access_token, refresh_token, metadata_json, disabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("acc_agy_2", "prv_agy_2", "subscription", "Work Google", "g2@example.com", "gid_2", "proj_2", "pro", "at_g2", "rt_g2", '{"accountTrack":"business"}', 0, "2026-01-02T11:05:00.000Z", "2026-01-02T11:05:00.000Z");

    // 3. One Claude connection with BOTH a subscription AND an API key:
    raw.exec(`
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES ('prv_claude_1', 'claude-team', 'Team Claude', 'claude', 1, '{"firstKind":"subscription"}', '2026-01-01T12:00:00.000Z', '2026-01-01T12:00:00.000Z');
    `);
    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, account_id, access_token, refresh_token, metadata_json, disabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("acc_cl_sub", "prv_claude_1", "subscription", "Sub A", "cl@example.com", "cl_uuid_1", "at_cl", "rt_cl", "{}", 0, "2026-01-01T12:05:00.000Z", "2026-01-01T12:05:00.000Z");
    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, account_id, access_token, refresh_token, metadata_json, disabled, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run("acc_cl_key", "prv_claude_1", "api_key", "Company Key", null, null, "sk-ant-api03-secret", null, "{}", 0, "2026-01-01T12:06:00.000Z", "2026-01-01T12:06:00.000Z");

    // 4. One openai_compatible provider (must remain untouched):
    raw.exec(`
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES ('prv_compat_1', 'custom-vllm', 'My vLLM', 'openai_compatible', 1, '{"baseUrl":"https://vllm.example/v1","apiKey":"sk-vllm"}', '2026-01-01T13:00:00.000Z', '2026-01-01T13:00:00.000Z');
    `);

    // 5. Usage logs across old slugs and duplicate account id:
    raw.exec(`
      INSERT INTO hub_usage_logs (id, user_id, kind, provider, model, requests, input_tokens, output_tokens, estimated_cost_usd, account_id, created_at)
      VALUES
        ('usg_1', 'usr_ana', 'llm', 'codex-work', 'gpt-5.3-codex', 1, 1000, 200, 0.05, 'acc_cx_dup_old', '2026-02-01T10:00:00.000Z'),
        ('usg_2', 'usr_ana', 'llm', 'codex-personal', 'o3', 1, 500, 100, 0.02, 'acc_cx_dup_new', '2026-02-02T10:00:00.000Z'),
        ('usg_3', 'usr_ben', 'llm', 'agy-consumer', 'gemini-3-pro', 1, 800, 150, 0.01, 'acc_agy_1', '2026-02-02T11:00:00.000Z'),
        ('usg_4', 'usr_ben', 'llm', 'claude-team', 'claude-sonnet-4-6', 1, 600, 120, 0.03, 'acc_cl_sub', '2026-02-02T12:00:00.000Z'),
        ('usg_5', 'usr_ana', 'llm', 'custom-vllm', 'qwen', 1, 300, 50, 0.001, NULL, '2026-02-02T13:00:00.000Z');
    `);
    raw.close();

    // Open via HubStore -> runs Migration 23!
    const store = new HubStore(dbPath);
    try {
      expect((store.raw.query("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(23);

      // Exactly 4 provider rows left: codex, antigravity, claude, custom-vllm.
      const providers = store.listProviders();
      expect(providers.map((p) => `${p.type}:${p.slug}:${p.name}:${p.enabled}`)).toEqual([
        "codex:codex:Codex:true",
        "antigravity:antigravity:Antigravity:true",
        "claude:claude:Claude:true",
        "openai_compatible:custom-vllm:My vLLM:true",
      ]);

      // Oldest row per type was kept (id preserved).
      const codex = store.getProviderByType("codex")!;
      const agy = store.getProviderByType("antigravity")!;
      const claude = store.getProviderByType("claude")!;
      expect(codex.id).toBe("prv_codex_1");
      expect(agy.id).toBe("prv_agy_1");
      expect(claude.id).toBe("prv_claude_1");

      // Codex config: union of models + preserved firstKind.
      expect(codex.config.models).toEqual(["gpt-5.3-codex", "gpt-5.2", "o3"]);
      expect(codex.config.firstKind).toBe("api_key");

      // Codex accounts: 3 accounts (dup merged into acc_cx_dup_new, paused account disabled, worker got "Work Codex" label).
      const cxAccounts = store.listProviderAccounts(codex.id);
      expect(cxAccounts.map((a) => a.id).sort()).toEqual(["acc_cx_a", "acc_cx_dup_new", "acc_cx_paused"]);

      const worker = cxAccounts.find((a) => a.id === "acc_cx_a")!;
      expect(worker.label).toBe("Work Codex");
      expect(worker.accessToken).toBe("at_worker");
      expect(worker.refreshToken).toBe("rt_worker");
      expect(worker.disabled).toBe(false);

      const deduped = cxAccounts.find((a) => a.id === "acc_cx_dup_new")!;
      expect(deduped.accessToken).toBe("at_dup_new");
      expect(deduped.refreshToken).toBe("rt_dup_new");
      // Kept newest quota and max lastUsedAt from both rows.
      expect(deduped.quota?.windows[0]?.usedPercent).toBe(25);
      expect(deduped.lastUsedAt).toBe("2026-02-01T11:00:00.000Z");
      // Old connection "codex-personal" had name === email, so empty label got loser's "Work Codex" (from codex-work).
      expect(deduped.label).toBe("Work Codex");

      const paused = cxAccounts.find((a) => a.id === "acc_cx_paused")!;
      expect(paused.disabled).toBe(true);

      // Antigravity: OAuth client config moved to each account, cleared from provider config, never leaked in summaries.
      expect(agy.config.clientVariant).toBeUndefined();
      expect(agy.config.oauthClientId).toBeUndefined();
      expect(agy.config.oauthClientSecret).toBeUndefined();
      const agyAccounts = store.listProviderAccounts(agy.id);
      expect(agyAccounts).toHaveLength(2);
      const g1 = agyAccounts.find((a) => a.id === "acc_agy_1")!;
      const g2 = agyAccounts.find((a) => a.id === "acc_agy_2")!;
      expect(g1.label).toBe("Consumer Agy");
      expect(g1.metadata).toMatchObject({
        clientVariant: "consumer",
        oauthClientId: "cid-consumer",
        oauthClientSecret: "csec-consumer-secret",
      });
      expect(g2.label).toBe("Work Google");
      expect(g2.metadata).toMatchObject({
        accountTrack: "business",
        clientVariant: "unified",
        oauthClientId: "cid-unified",
        oauthClientSecret: "csec-unified-secret",
      });

      const agySummary = store.summarizeProvider(agy, "https://hub.example", true);
      const serialized = JSON.stringify(agySummary);
      expect(serialized).not.toContain("csec-consumer-secret");
      expect(serialized).not.toContain("csec-unified-secret");
      expect(serialized).not.toContain("at_g1");
      expect(serialized).not.toContain("rt_g1");
      for (const accSummary of agySummary.accounts ?? []) {
        expect(() => HubProviderAccountSummarySchema.parse(accSummary)).not.toThrow();
      }

      // Claude: both subscription and API key preserved intact.
      const clAccounts = store.listProviderAccounts(claude.id);
      expect(clAccounts.map((a) => `${a.id}:${a.kind}`)).toEqual(["acc_cl_sub:subscription", "acc_cl_key:api_key"]);

      // Old slugs stored in hub_provider_addresses and resolve to the pooled row; never shown in listProviders().
      expect(store.listProviderAddresses().map((a) => `${a.slug}->${a.providerId}`)).toEqual([
        "agy-consumer->prv_agy_1",
        "agy-unified->prv_agy_1",
        "claude-team->prv_claude_1",
        "codex-paused->prv_codex_1",
        "codex-personal->prv_codex_1",
        "codex-work->prv_codex_1",
      ]);
      expect(store.resolveProviderByAddress("codex-personal")?.id).toBe(codex.id);
      expect(store.resolveProviderByAddress("agy-unified")?.id).toBe(agy.id);
      expect(store.resolveProviderByAddress("claude-team")?.id).toBe(claude.id);
      expect(store.resolveProviderByAddress("codex")?.id).toBe(codex.id);

      // Usage logs: all 5 rows preserved, providers remapped to canonical slugs, duplicate account usage moved to winner.
      const usageRows = store.raw
        .query("SELECT id, provider, account_id, input_tokens FROM hub_usage_logs ORDER BY id ASC")
        .all() as { id: string; provider: string; account_id: string | null; input_tokens: number }[];
      expect(usageRows).toEqual([
        { id: "usg_1", provider: "codex", account_id: "acc_cx_dup_new", input_tokens: 1000 },
        { id: "usg_2", provider: "codex", account_id: "acc_cx_dup_new", input_tokens: 500 },
        { id: "usg_3", provider: "antigravity", account_id: "acc_agy_1", input_tokens: 800 },
        { id: "usg_4", provider: "claude", account_id: "acc_cl_sub", input_tokens: 600 },
        { id: "usg_5", provider: "custom-vllm", account_id: null, input_tokens: 300 },
      ]);

      // Users' allowedProviders remapped ONLY when every switched-on account in the merged pool was reachable before:
      // - Ana had BOTH enabled Codex connections (codex-work + codex-personal; codex-paused was off) -> upgraded to "codex".
      // - Ana only had p:agy-unified (NOT agy-consumer) -> stays "p:agy-unified" (never widens to agy-consumer).
      // - Ben had the only Claude connection (claude-team) -> upgraded to "claude".
      // - Ben only had llm:agy-consumer (NOT agy-unified) -> stays "llm:agy-consumer".
      expect(store.getUser("usr_ana")?.allowedProviders).toEqual(["codex", "p:agy-unified", "custom-vllm"]);
      expect(store.getUser("usr_ben")?.allowedProviders).toEqual(["claude", "llm:agy-consumer"]);

      // Unique index prevents creating a second pooled provider row.
      expect(() =>
        store.raw
          .query(
            `INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
             VALUES ('prv_dup', 'codex-2', 'Codex 2', 'codex', 1, '{}', '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')`,
          )
          .run(),
      ).toThrow();
    } finally {
      store.close();
    }
  });

  test("duplicate account picks working sign-in over newer broken or disabled sign-in, and all-disabled pool stays disabled", () => {
    const dbPath = makeTempDb();
    const raw = buildDbAtVersion22(dbPath);

    raw.exec(`
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_c1', 'claude-1', 'Claude One', 'claude', 1, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_c2', 'claude-2', 'Claude Two', 'claude', 1, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
        ('prv_x1', 'codex-off-1', 'Off One', 'codex', 0, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_x2', 'codex-off-2', 'Off Two', 'codex', 0, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
    `);
    // Older working account vs newer broken (last_error set) account with same email.
    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, access_token, refresh_token, last_error, disabled, created_at, updated_at
         ) VALUES (?, ?, 'subscription', ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run("acc_good", "prv_c1", "Good", "same@example.com", "at_good", "rt_good", null, "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, access_token, refresh_token, last_error, disabled, created_at, updated_at
         ) VALUES (?, ?, 'subscription', ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .run("acc_broken", "prv_c2", "Broken", "same@example.com", "at_broken", "rt_broken", "token refresh failed", "2026-01-02T00:00:00.000Z", "2026-02-01T00:00:00.000Z");

    raw
      .query(
        `INSERT INTO hub_provider_accounts (
           id, provider_id, kind, label, email, access_token, disabled, created_at, updated_at
         ) VALUES (?, ?, 'subscription', '', ?, ?, 0, ?, ?)`,
      )
      .run("acc_off", "prv_x1", "off@example.com", "at_off", "2026-01-01T00:00:00.000Z", "2026-01-01T00:00:00.000Z");
    raw.close();

    const store = new HubStore(dbPath);
    try {
      const claude = store.getProviderByType("claude")!;
      const clAccts = store.listProviderAccounts(claude.id);
      expect(clAccts).toHaveLength(1);
      expect(clAccts[0]!.id).toBe("acc_good");
      expect(clAccts[0]!.accessToken).toBe("at_good");

      const codex = store.getProviderByType("codex")!;
      expect(codex.enabled).toBe(false);
      const cxAccts = store.listProviderAccounts(codex.id);
      expect(cxAccts).toHaveLength(1);
      expect(cxAccts[0]!.disabled).toBe(true);
      expect(cxAccts[0]!.label).toBe("Off One");
    } finally {
      store.close();
    }
  });

  test("hub_chat_accounts throttles unchanged writes, expires after 30 days, and cascades on account/user delete", () => {
    const store = new HubStore(":memory:");
    try {
      const user = store.createUser({ email: "ana@example.com", name: "Ana", role: "person", allowedProviders: [], monthlyTokenLimit: null });
      const prov = store.ensurePooledProvider("claude").provider;
      const a1 = store.createProviderAccount({ providerId: prov.id, label: "A1", accessToken: "t1" });
      const a2 = store.createProviderAccount({ providerId: prov.id, label: "A2", accessToken: "t2" });

      const t0 = new Date("2026-05-01T10:00:00.000Z");
      expect(store.setChatAccount(user.id, prov.id, "hash_chat_1", a1.id, t0)).toBe(true);
      // Same account within 1 minute -> skipped write.
      expect(store.setChatAccount(user.id, prov.id, "hash_chat_1", a1.id, new Date(t0.getTime() + 30_000))).toBe(false);
      // Same account after 61 seconds -> writes updated timestamp.
      expect(store.setChatAccount(user.id, prov.id, "hash_chat_1", a1.id, new Date(t0.getTime() + 61_000))).toBe(true);
      // Moving to another account writes immediately even within 1 second.
      expect(store.setChatAccount(user.id, prov.id, "hash_chat_1", a2.id, new Date(t0.getTime() + 62_000))).toBe(true);
      expect(store.getChatAccount(user.id, prov.id, "hash_chat_1", new Date(t0.getTime() + 63_000))?.accountId).toBe(a2.id);

      // Recent chat count in 24h window reflects a2 = 1.
      const summary = store.summarizeProvider(prov, "https://hub.example", true, new Date(t0.getTime() + 65_000));
      expect(summary.accounts?.find((a) => a.id === a2.id)?.chats).toBe(1);
      expect(summary.accounts?.find((a) => a.id === a1.id)?.chats).toBe(0);

      // After 30 days it is no longer returned and pruned.
      const after31d = new Date(t0.getTime() + 31 * 86_400_000);
      expect(store.getChatAccount(user.id, prov.id, "hash_chat_1", after31d)).toBeNull();
      expect(store.pruneChatAccounts(after31d)).toBe(1);

      // Re-insert and verify cascade delete with account and with user.
      store.setChatAccount(user.id, prov.id, "hash_chat_2", a1.id, t0);
      store.setChatAccount(user.id, prov.id, "hash_chat_3", a2.id, t0);
      store.setAccountLimit(a1.id, "claude", new Date(t0.getTime() + 300_000).toISOString(), "429");
      expect(store.listAccountLimits(a1.id, t0)).toHaveLength(1);

      store.deleteProviderAccount(a1.id);
      expect(store.getChatAccount(user.id, prov.id, "hash_chat_2", t0)).toBeNull();
      expect(store.listAccountLimits(a1.id, t0)).toHaveLength(0);
      expect(store.getChatAccount(user.id, prov.id, "hash_chat_3", t0)?.accountId).toBe(a2.id);

      // Deleting user cascades remaining chat rows.
      store.raw.query("DELETE FROM hub_users WHERE id = ?").run(user.id);
      expect(store.raw.query("SELECT COUNT(*) AS n FROM hub_chat_accounts").get()).toEqual({ n: 0 });

      // Ensure sanitizeProviderAccount default works standalone.
      expect(sanitizeProviderAccount(a2)).toMatchObject({ chats: 0, limits: [], inUse: 0 });
    } finally {
      store.close();
    }
  });

  test("account identity: two seats of one workspace and same email across two workspaces stay separate, no transitive merging, same seat renews", () => {
    const dbPath = makeTempDb();
    const raw = buildDbAtVersion22(dbPath);

    raw.exec(`
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_x1', 'codex-team-1', 'Team 1', 'codex', 1, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_x2', 'codex-team-2', 'Team 2', 'codex', 1, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
        ('prv_x3', 'codex-personal', 'Personal', 'codex', 1, '{}', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
    `);

    const ins = raw.query(
      `INSERT INTO hub_provider_accounts (
         id, provider_id, kind, label, email, account_id, access_token, refresh_token, disabled, created_at, updated_at
       ) VALUES (?, ?, 'subscription', ?, ?, ?, ?, ?, 0, ?, ?)`,
    );
    // 1. Two different people in the SAME ChatGPT Team workspace (`ws_team`) -> MUST stay TWO accounts!
    ins.run("acc_ana_team", "prv_x1", "Ana Team", "ana@example.com", "ws_team", "at_ana_team", "rt_1", "2026-01-01T01:00:00.000Z", "2026-01-01T01:00:00.000Z");
    ins.run("acc_ben_team", "prv_x2", "Ben Team", "ben@example.com", "ws_team", "at_ben_team", "rt_2", "2026-01-02T01:00:00.000Z", "2026-01-02T01:00:00.000Z");

    // 2. Same email (`ana@example.com`) in a PERSONAL workspace (`ws_personal`) -> MUST stay separate from `ws_team`!
    ins.run("acc_ana_personal", "prv_x3", "Ana Personal", "ana@example.com", "ws_personal", "at_ana_pers", "rt_3", "2026-01-03T01:00:00.000Z", "2026-01-03T01:00:00.000Z");

    // 3. Transitive bridge row (`email = ana@example.com`, `account_id = NULL`) -> MUST NOT join `ws_team` and `ws_personal`!
    ins.run("acc_ana_bridge", "prv_x2", "Ana Bridge", "ana@example.com", null, "at_ana_bridge", "rt_4", "2026-01-01T00:30:00.000Z", "2026-01-01T00:30:00.000Z");

    // 4. Genuine duplicate of `acc_ben_team` (same workspace `ws_team` AND same email `BEN@example.com`, newer) -> merges cleanly!
    ins.run("acc_ben_team_new", "prv_x3", "Ben Team New", "BEN@example.com", "ws_team", "at_ben_team_new", "rt_2b", "2026-01-04T01:00:00.000Z", "2026-01-04T01:00:00.000Z");

    raw.close();

    const store = new HubStore(dbPath);
    try {
      const codex = store.getProviderByType("codex")!;
      const accts = store.listProviderAccounts(codex.id);
      // Expect exactly 3 accounts: Ana (ws_team), Ana (ws_personal), Ben (ws_team, newest sign-in).
      expect(accts).toHaveLength(3);
      expect(accts.map((a) => `${a.accountId}:${a.email?.toLowerCase()}`).sort()).toEqual([
        "ws_personal:ana@example.com",
        "ws_team:ana@example.com",
        "ws_team:ben@example.com",
      ]);
      expect(accts.find((a) => a.accountId === "ws_team" && a.email?.toLowerCase() === "ben@example.com")?.accessToken).toBe("at_ben_team_new");

      // Now test `upsertProviderAccountWithStatus` directly:
      // a) Adding a third seat in `ws_team` (cara@example.com) -> NEW account (`renewed: false`).
      const cara = store.upsertProviderAccountWithStatus({
        providerId: codex.id,
        label: "Cara Team",
        email: "cara@example.com",
        accountId: "ws_team",
        accessToken: "at_cara",
        refreshToken: "rt_cara",
      });
      expect(cara.renewed).toBe(false);
      expect(store.listProviderAccounts(codex.id)).toHaveLength(4);

      // b) Adding `cara@example.com` in a second workspace (`ws_other`) -> NEW account (`renewed: false`).
      const caraOther = store.upsertProviderAccountWithStatus({
        providerId: codex.id,
        label: "Cara Other",
        email: "cara@example.com",
        accountId: "ws_other",
        accessToken: "at_cara_other",
        refreshToken: "rt_cara_other",
      });
      expect(caraOther.renewed).toBe(false);
      expect(store.listProviderAccounts(codex.id)).toHaveLength(5);

      // c) Re-signing in the SAME seat (`ws_team` + `CARA@example.com`) -> RENEWED (`renewed: true`), still 5 accounts!
      const caraRenewed = store.upsertProviderAccountWithStatus({
        providerId: codex.id,
        label: "Cara Team Renewed",
        email: "CARA@example.com",
        accountId: "ws_team",
        accessToken: "at_cara_v2",
        refreshToken: "rt_cara_v2",
      });
      expect(caraRenewed.renewed).toBe(true);
      expect(caraRenewed.account.id).toBe(cara.account.id);
      expect(caraRenewed.account.accessToken).toBe("at_cara_v2");
      expect(store.listProviderAccounts(codex.id)).toHaveLength(5);
    } finally {
      store.close();
    }
  });

  test("migration 23 allowlists: empty stays all, disabled-only and partial subsets keep old slug unmapped, full coverage upgrades", () => {
    const dbPath = makeTempDb();
    const raw = buildDbAtVersion22(dbPath);
    raw.exec(`
      INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, created_at, updated_at)
      VALUES
        ('usr_all', 'all@example.com', 'All', 'person', 'wt_all', '[]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('usr_partial', 'partial@example.com', 'Partial', 'person', 'wt_part', '["codex-a"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('usr_both', 'both@example.com', 'Both', 'person', 'wt_both', '["codex-a","codex-b"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('usr_off_only', 'off@example.com', 'OffOnly', 'person', 'wt_off', '["claude-off"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('usr_dedup', 'dedup@example.com', 'Dedup', 'person', 'wt_ded', '["agy-1"]', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');
      INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
      VALUES
        ('prv_cx_a', 'codex-a', 'Codex A', 'codex', 1, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_cx_b', 'codex-b', 'Codex B', 'codex', 1, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
        ('prv_cl_off', 'claude-off', 'Claude Off', 'claude', 0, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_agy_1', 'agy-1', 'Agy 1', 'antigravity', 1, '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'),
        ('prv_agy_2', 'agy-2', 'Agy 2', 'antigravity', 1, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z');
    `);
    const ins = raw.query(
      `INSERT INTO hub_provider_accounts (
         id, provider_id, kind, label, email, account_id, access_token, refresh_token, metadata_json, disabled, created_at, updated_at
       ) VALUES (?, ?, 'subscription', ?, ?, ?, ?, ?, '{}', 0, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
    );
    ins.run("acc_cx_a", "prv_cx_a", "A", "a@example.com", "ws_a", "at_a", "rt_a");
    ins.run("acc_cx_b", "prv_cx_b", "B", "b@example.com", "ws_b", "at_b", "rt_b");
    ins.run("acc_cl_off", "prv_cl_off", "Off", "off@example.com", "cl_off", "at_off", "rt_off");
    // Same Google seat duplicated across agy-1 and agy-2: after dedup, usr_dedup could already reach the single enabled seat.
    ins.run("acc_agy_1", "prv_agy_1", "G", "same@example.com", "gid_same", "at_g1", "rt_g1");
    ins.run("acc_agy_2", "prv_agy_2", "G", "same@example.com", "gid_same", "at_g2", "rt_g2");
    raw.close();

    const store = new HubStore(dbPath);
    try {
      expect(store.getUser("usr_all")?.allowedProviders).toEqual([]);
      expect(store.getUser("usr_partial")?.allowedProviders).toEqual(["codex-a"]);
      expect(store.getUser("usr_both")?.allowedProviders).toEqual(["codex"]);
      expect(store.getUser("usr_off_only")?.allowedProviders).toEqual(["claude-off"]);
      expect(store.getUser("usr_dedup")?.allowedProviders).toEqual(["antigravity"]);
    } finally {
      store.close();
    }
  });

  test("F4 table test: all slug-collision combinations and p:<type>, p/<type>, /p/<type>, llm:<type>, bare allowlist forms", () => {
    interface Case {
      name: string;
      type: "claude" | "codex" | "antigravity";
      existingCustomSlugs: string[];
      pooledRows: Array<{ id: string; slug: string; enabled: number; withAccount: boolean }>;
      userAllowed: string[];
      expectedCompatSlug: string;
      expectedUserAllowed: string[];
      mayReachPooled: boolean;
      mayReachCompat: boolean;
    }

    const cases: Case[] = [
      {
        name: "p:claude on colliding compat -> rewritten to p:claude-custom, blocked from pooled claude",
        type: "claude",
        existingCustomSlugs: [],
        pooledRows: [{ id: "prv_p1", slug: "claude-corp", enabled: 1, withAccount: true }],
        userAllowed: ["p:claude"],
        expectedCompatSlug: "claude-custom",
        expectedUserAllowed: ["p:claude-custom"],
        mayReachPooled: false,
        mayReachCompat: true,
      },
      {
        name: "p/codex on colliding compat -> rewritten to p/codex-custom, blocked from pooled codex",
        type: "codex",
        existingCustomSlugs: [],
        pooledRows: [{ id: "prv_p1", slug: "codex-team", enabled: 1, withAccount: true }],
        userAllowed: ["p/codex"],
        expectedCompatSlug: "codex-custom",
        expectedUserAllowed: ["p/codex-custom"],
        mayReachPooled: false,
        mayReachCompat: true,
      },
      {
        name: "/p/antigravity with existing antigravity-custom -> rewritten to /p/antigravity-custom-2",
        type: "antigravity",
        existingCustomSlugs: ["antigravity-custom"],
        pooledRows: [{ id: "prv_p1", slug: "agy-corp", enabled: 1, withAccount: true }],
        userAllowed: ["/p/antigravity"],
        expectedCompatSlug: "antigravity-custom-2",
        expectedUserAllowed: ["/p/antigravity-custom-2"],
        mayReachPooled: false,
        mayReachCompat: true,
      },
      {
        name: "p:claude with both claude-custom and claude-custom-2 taken -> rewritten to p:claude-custom-3",
        type: "claude",
        existingCustomSlugs: ["claude-custom", "claude-custom-2"],
        pooledRows: [{ id: "prv_p1", slug: "claude-corp", enabled: 1, withAccount: true }],
        userAllowed: ["p:claude"],
        expectedCompatSlug: "claude-custom-3",
        expectedUserAllowed: ["p:claude-custom-3"],
        mayReachPooled: false,
        mayReachCompat: true,
      },
      {
        name: "bare 'claude' when pooled claude was disabled -> rewritten to claude-custom only (no pooled escalation)",
        type: "claude",
        existingCustomSlugs: [],
        pooledRows: [{ id: "prv_p1", slug: "claude-off", enabled: 0, withAccount: true }],
        userAllowed: ["claude"],
        expectedCompatSlug: "claude-custom",
        expectedUserAllowed: ["claude-custom"],
        mayReachPooled: false,
        mayReachCompat: true,
      },
      {
        name: "bare 'claude' when pooled claude was enabled -> keeps claude AND adds claude-custom",
        type: "claude",
        existingCustomSlugs: [],
        pooledRows: [{ id: "prv_p1", slug: "claude-corp", enabled: 1, withAccount: true }],
        userAllowed: ["claude"],
        expectedCompatSlug: "claude-custom",
        expectedUserAllowed: ["claude", "claude-custom"],
        mayReachPooled: true,
        mayReachCompat: true,
      },
      {
        name: "llm:codex when pooled codex was disabled -> rewritten to llm:codex-custom only",
        type: "codex",
        existingCustomSlugs: [],
        pooledRows: [{ id: "prv_p1", slug: "codex-off", enabled: 0, withAccount: true }],
        userAllowed: ["llm:codex"],
        expectedCompatSlug: "codex-custom",
        expectedUserAllowed: ["llm:codex-custom"],
        mayReachPooled: false,
        mayReachCompat: true,
      },
      {
        name: "0-account vacuous case: two enabled 0-account codex connections, user allowed only codex-a -> stays codex-a",
        type: "codex",
        existingCustomSlugs: [],
        pooledRows: [
          { id: "prv_p1", slug: "codex-a", enabled: 1, withAccount: false },
          { id: "prv_p2", slug: "codex-b", enabled: 1, withAccount: false },
        ],
        userAllowed: ["codex-a"],
        expectedCompatSlug: "codex-custom",
        expectedUserAllowed: ["codex-a"],
        mayReachPooled: false,
        mayReachCompat: false,
      },
    ];

    for (const tc of cases) {
      const dbPath = makeTempDb();
      const raw = buildDbAtVersion22(dbPath);
      raw
        .query(
          `INSERT INTO hub_users (id, email, name, role, webhook_token, allowed_providers_json, created_at, updated_at)
           VALUES ('usr_1', 'u@example.com', 'U', 'person', 'wt_1', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(JSON.stringify(tc.userAllowed));
      raw
        .query(
          `INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
           VALUES ('prv_compat', ?, 'Compat', 'openai_compatible', 1, '{"baseUrl":"https://local.test/v1","apiKey":"sk-1"}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
        )
        .run(tc.type);
      for (let i = 0; i < tc.existingCustomSlugs.length; i++) {
        raw
          .query(
            `INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
             VALUES (?, ?, 'Existing', 'openai_compatible', 1, '{}', '2026-01-01T00:01:00.000Z', '2026-01-01T00:01:00.000Z')`,
          )
          .run(`prv_ex_${i}`, tc.existingCustomSlugs[i]!);
      }
      for (let i = 0; i < tc.pooledRows.length; i++) {
        const pr = tc.pooledRows[i]!;
        raw
          .query(
            `INSERT INTO hub_providers (id, slug, name, type, enabled, config_json, created_at, updated_at)
             VALUES (?, ?, 'Pooled', ?, ?, '{}', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
          )
          .run(pr.id, pr.slug, tc.type, pr.enabled);
        if (pr.withAccount) {
          raw
            .query(
              `INSERT INTO hub_provider_accounts (
                 id, provider_id, kind, label, email, account_id, access_token, metadata_json, disabled, created_at, updated_at
               ) VALUES (?, ?, 'subscription', 'Acct', ?, ?, 'at_1', '{}', 0, '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z')`,
            )
            .run(`acc_${i}`, pr.id, `p${i}@example.com`, `aid_${i}`);
        }
      }
      raw.close();

      const store = new HubStore(dbPath);
      try {
        const compat = store.getProvider("prv_compat")!;
        const pooled = store.getProviderByType(tc.type)!;
        const user = store.getUser("usr_1")!;
        expect([tc.name, compat.slug]).toEqual([tc.name, tc.expectedCompatSlug]);
        expect([tc.name, user.allowedProviders]).toEqual([tc.name, tc.expectedUserAllowed]);

        const allowed = (p: { slug: string; type: string }) => {
          const accepted = new Set([
            "*",
            p.slug,
            p.type,
            `llm:${p.slug}`,
            `llm/${p.slug}`,
            `llm:${p.type}`,
            `llm/${p.type}`,
            `p:${p.slug}`,
            `p/${p.slug}`,
            `/p/${p.slug}`,
          ]);
          return user.allowedProviders.length === 0 || user.allowedProviders.some((e) => accepted.has(e));
        };
        expect([tc.name, allowed(pooled)]).toEqual([tc.name, tc.mayReachPooled]);
        expect([tc.name, allowed(compat)]).toEqual([tc.name, tc.mayReachCompat]);
      } finally {
        store.close();
      }
    }
  });
});
