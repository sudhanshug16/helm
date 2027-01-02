import { afterEach, describe, expect, test } from "bun:test";
import { HubProviderAccountSummarySchema, HubProviderListSchema, HubUsageAnalyticsSchema } from "@helm/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  choosePoolAccounts,
  extractChatKey,
  isRequestDependentLimitError,
  MAX_FREE_TEXT_REST_MS,
  MAX_STRUCTURED_REST_MS,
  modelGroupFor,
  parseDurationMs,
  parseRestDecision,
  PoolRuntimeTracker,
  QUOTA_FRESH_MS,
  quotaShowsRoomForGroup,
  REST_RECHECK_INTERVAL_MS,
  shouldRecheckLongRest,
} from "../providers/pool";
import { buildAntigravityForwardRequest } from "../providers/antigravity";
import { buildClaudeApiKeyRequest, buildClaudeForwardRequest } from "../providers/claude";
import { buildCodexApiKeyRequest, buildCodexForwardRequest } from "../providers/codex";
import { buildOpenAiCompatForwardRequest } from "../providers/openai-compat";
import { STRIPPED_VENDOR_IDENTITY_HEADERS } from "../providers/types";
import { loadPeopleDashboard } from "../people-dashboard";
import type { HubProviderAccount } from "../db";
import { createHubServer, type HubServer, type HubServerOptions } from "../server";
import { call, createUser, type Json } from "./helpers";

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()?.();
});

function makeTempDir(prefix = "helm-hub-pools-"): string {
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

function fakeAccount(overrides: Partial<HubProviderAccount> & { id: string }): HubProviderAccount {
  return {
    providerId: "prv_1",
    kind: "subscription",
    label: overrides.id,
    email: `${overrides.id}@example.com`,
    accountId: overrides.id,
    projectId: null,
    planType: "pro",
    accessToken: `at_${overrides.id}`,
    refreshToken: `rt_${overrides.id}`,
    idToken: null,
    expiresAt: null,
    metadata: {},
    quota: null,
    quotaUpdatedAt: null,
    cooldownUntil: null,
    lastUsedAt: null,
    lastError: null,
    disabled: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("pool pure functions (clock-driven)", () => {
  const T0 = Date.parse("2026-06-01T12:00:00.000Z");

  test("picks account with most room in tightest relevant window, treating expired resetAt as empty (100%)", () => {
    const a1 = fakeAccount({
      id: "acc_1",
      quotaUpdatedAt: new Date(T0 - 60_000).toISOString(),
      quota: {
        fetchedAt: new Date(T0 - 60_000).toISOString(),
        source: "poll",
        windows: [
          { name: "5h", usedPercent: 20, remainingPercent: 80, resetAt: new Date(T0 + 3600_000).toISOString() },
          { name: "7d", usedPercent: 75, remainingPercent: 25, resetAt: new Date(T0 + 86_400_000).toISOString() },
        ],
      },
    });
    const a2 = fakeAccount({
      id: "acc_2",
      quotaUpdatedAt: new Date(T0 - 60_000).toISOString(),
      quota: {
        fetchedAt: new Date(T0 - 60_000).toISOString(),
        source: "poll",
        windows: [
          { name: "5h", usedPercent: 50, remainingPercent: 50, resetAt: new Date(T0 + 3600_000).toISOString() },
          { name: "7d", usedPercent: 40, remainingPercent: 60, resetAt: new Date(T0 + 86_400_000).toISOString() },
        ],
      },
    });
    const a3 = fakeAccount({
      id: "acc_3",
      quotaUpdatedAt: new Date(T0 - 60_000).toISOString(),
      quota: {
        fetchedAt: new Date(T0 - 60_000).toISOString(),
        source: "poll",
        windows: [
          // Reset time already passed -> counts as 100% room!
          { name: "5h", usedPercent: 95, remainingPercent: 5, resetAt: new Date(T0 - 1_000).toISOString() },
          { name: "7d", usedPercent: 10, remainingPercent: 90, resetAt: new Date(T0 + 86_400_000).toISOString() },
        ],
      },
    });

    const res = choosePoolAccounts({
      providerType: "claude",
      accounts: [a1, a2, a3],
      model: "claude-sonnet-4-6",
      nowMs: T0,
    });
    // Effective rooms: a3 = min(100, 90) = 90, a2 = min(50, 60) = 50, a1 = min(80, 25) = 25.
    expect(res.candidates.map((a) => a.id)).toEqual(["acc_3", "acc_2", "acc_1"]);
    expect(res.staleQuotaAccountIds).toEqual([]);
  });

  test("Antigravity balances by the asked model's group window, not unrelated groups", () => {
    const a1 = fakeAccount({
      id: "acc_1",
      quotaUpdatedAt: new Date(T0 - 60_000).toISOString(),
      quota: {
        fetchedAt: new Date(T0 - 60_000).toISOString(),
        source: "poll",
        windows: [
          { name: "claude-sonnet-4-6", remainingPercent: 10 },
          { name: "gemini-3-pro-high", remainingPercent: 95 },
        ],
      },
    });
    const a2 = fakeAccount({
      id: "acc_2",
      quotaUpdatedAt: new Date(T0 - 60_000).toISOString(),
      quota: {
        fetchedAt: new Date(T0 - 60_000).toISOString(),
        source: "poll",
        windows: [
          { name: "claude-sonnet-4-6", remainingPercent: 85 },
          { name: "gemini-3-pro-high", remainingPercent: 20 },
        ],
      },
    });

    expect(
      choosePoolAccounts({ providerType: "antigravity", accounts: [a1, a2], model: "claude-opus-4-6", nowMs: T0 }).candidates.map((a) => a.id),
    ).toEqual(["acc_2", "acc_1"]);
    expect(
      choosePoolAccounts({ providerType: "antigravity", accounts: [a1, a2], model: "gemini-3-pro", nowMs: T0 }).candidates.map((a) => a.id),
    ).toEqual(["acc_1", "acc_2"]);
    expect(modelGroupFor("antigravity", "claude-sonnet-4-6")).toBe("claude");
    expect(modelGroupFor("antigravity", "gemini-3-flash")).toBe("gemini-flash");
    expect(modelGroupFor("antigravity", "gemini-3-pro-high")).toBe("gemini");
  });

  test("burst of 20 simultaneous new chats spreads across accounts instead of landing on one", () => {
    const quota = {
      fetchedAt: new Date(T0 - 10_000).toISOString(),
      source: "poll" as const,
      windows: [{ name: "primary", remainingPercent: 80 }],
    };
    const accounts = [
      fakeAccount({ id: "acc_a", quota, quotaUpdatedAt: quota.fetchedAt }),
      fakeAccount({ id: "acc_b", quota, quotaUpdatedAt: quota.fetchedAt }),
      fakeAccount({ id: "acc_c", quota, quotaUpdatedAt: quota.fetchedAt }),
    ];
    const tracker = new PoolRuntimeTracker();
    const counts = new Map<string, number>();

    for (let i = 0; i < 20; i++) {
      const sel = choosePoolAccounts({
        providerType: "codex",
        accounts,
        inUseCounts: tracker.inUseSnapshot(),
        recentAssignments: tracker.recentSnapshot(T0),
        turnCursor: tracker.getCursor("prv_1"),
        nowMs: T0,
      });
      const picked = sel.candidates[0]!.id;
      counts.set(picked, (counts.get(picked) ?? 0) + 1);
      tracker.recordNewAssignment("prv_1", picked, T0);
    }

    expect(counts.get("acc_a")).toBeGreaterThanOrEqual(6);
    expect(counts.get("acc_b")).toBeGreaterThanOrEqual(6);
    expect(counts.get("acc_c")).toBeGreaterThanOrEqual(6);
  });

  test("stale (>15 min) or missing quota marks accounts for background refresh and uses LRU + turn order", () => {
    const staleAt = new Date(T0 - QUOTA_FRESH_MS - 60_000).toISOString();
    const a1 = fakeAccount({
      id: "acc_1",
      lastUsedAt: new Date(T0 - 10_000).toISOString(),
      quotaUpdatedAt: staleAt,
      quota: { fetchedAt: staleAt, source: "poll", windows: [{ name: "5h", remainingPercent: 99 }] },
    });
    const a2 = fakeAccount({
      id: "acc_2",
      lastUsedAt: new Date(T0 - 120_000).toISOString(),
      quota: null,
    });

    const res = choosePoolAccounts({ providerType: "claude", accounts: [a1, a2], nowMs: T0 });
    expect(res.candidates.map((a) => a.id)).toEqual(["acc_2", "acc_1"]);
    expect(res.staleQuotaAccountIds.sort()).toEqual(["acc_1", "acc_2"]);
  });

  test("parses rest durations without 1-hour cap from Retry-After, vendor body, Google RetryInfo/quotaResetDelay, and quota windows", () => {
    expect(parseDurationMs("2h15m30s")).toBe((2 * 3600 + 15 * 60 + 30) * 1000);
    expect(parseDurationMs({ seconds: 180, nanos: 500_000_000 })).toBe(180_500);

    // 1. Retry-After > 1 hour (3 hours) is NOT capped at 1 hour.
    const rHeader = parseRestDecision({
      providerType: "claude",
      model: "claude-sonnet-4-6",
      headers: new Headers({ "retry-after": "10800" }),
      nowMs: T0,
    });
    expect(rHeader.scope).toBe("account");
    expect(Date.parse(rHeader.until) - T0).toBe(10_800_000);

    // 2. Codex body `resets_at` (4 hours ahead).
    const fourHoursEpoch = Math.floor((T0 + 4 * 3600_000) / 1000);
    const rCodex = parseRestDecision({
      providerType: "codex",
      model: "gpt-5.3-codex",
      headers: new Headers(),
      bodyText: JSON.stringify({ error: { type: "usage_limit_reached", resets_at: fourHoursEpoch } }),
      nowMs: T0,
    });
    expect(rCodex.scope).toBe("account");
    expect(Date.parse(rCodex.until)).toBe(fourHoursEpoch * 1000);

    // 3. Google Antigravity ErrorInfo quotaResetDelay (2h30m) rests only the asked model group ("claude").
    const rAgy = parseRestDecision({
      providerType: "antigravity",
      model: "claude-sonnet-4-6",
      headers: new Headers(),
      bodyText: JSON.stringify({
        error: {
          code: 429,
          details: [
            { "@type": "type.googleapis.com/google.rpc.ErrorInfo", metadata: { quotaResetDelay: "2h30m" } },
          ],
        },
      }),
      nowMs: T0,
    });
    expect(rAgy.scope).toBe("group");
    expect(rAgy.group).toBe("claude");
    expect(Date.parse(rAgy.until) - T0).toBe(2.5 * 3600_000);

    // 4. Full quota window resetAt when no header or body reset is given.
    const winReset = new Date(T0 + 5 * 3600_000).toISOString();
    const rWin = parseRestDecision({
      providerType: "codex",
      model: "gpt-5.3-codex",
      headers: new Headers(),
      storedQuota: {
        fetchedAt: new Date(T0).toISOString(),
        source: "poll",
        windows: [{ name: "primary", usedPercent: 100, remainingPercent: 0, resetAt: winReset }],
      },
      nowMs: T0,
    });
    expect(rWin.until).toBe(winReset);

    // 5. Fallback 60s when nothing else is present.
    const rFallback = parseRestDecision({
      providerType: "claude",
      headers: new Headers(),
      nowMs: T0,
    });
    expect(Date.parse(rFallback.until) - T0).toBe(60_000);

    // 6. Quota showing room again clears rest.
    expect(
      quotaShowsRoomForGroup(
        "antigravity",
        { fetchedAt: new Date(T0).toISOString(), source: "poll", windows: [{ name: "claude-sonnet-4-6", remainingPercent: 40 }] },
        "claude",
        T0,
      ),
    ).toBe(true);
    expect(
      quotaShowsRoomForGroup(
        "antigravity",
        { fetchedAt: new Date(T0).toISOString(), source: "poll", windows: [{ name: "claude-sonnet-4-6", remainingPercent: 0 }] },
        "claude",
        T0,
      ),
    ).toBe(false);
  });

  test("extractChatKey priority: x-helm-chat > session header > body cache/session key > first user message + system, per user+provider", () => {
    const enc = (o: unknown) => new TextEncoder().encode(JSON.stringify(o));

    const k1 = extractChatKey(new Headers({ "x-helm-chat": "thr_123", "session-id": "s1" }), enc({ prompt_cache_key: "p1" }), "u1", "prv1");
    expect(k1?.source).toBe("helm");
    // Same x-helm-chat for another user -> different hash!
    const kOtherUser = extractChatKey(new Headers({ "x-helm-chat": "thr_123" }), null, "u2", "prv1");
    expect(kOtherUser?.chatHash).not.toBe(k1?.chatHash);
    expect(k1?.chatHash).toMatch(/^[0-9a-f]{64}$/);
    expect(k1?.chatHash).not.toContain("thr_123");

    // Invalid x-helm-chat (>200 chars or non-ASCII) falls through to session header.
    const kInvalid = extractChatKey(new Headers({ "x-helm-chat": "bad\u0007chat", "session-id": "s1" }), null, "u1", "prv1");
    expect(kInvalid?.source).toBe("header");

    // Body prompt_cache_key.
    const kBody = extractChatKey(new Headers(), enc({ prompt_cache_key: "cache_k_1", messages: [{ role: "user", content: "hi" }] }), "u1", "prv1");
    expect(kBody?.source).toBe("body");

    // First user message + system text stays identical across multi-turn follow-ups!
    const turn1 = extractChatKey(
      new Headers(),
      enc({ system: "Be concise.", messages: [{ role: "user", content: "Explain pools." }] }),
      "u1",
      "prv1",
    );
    const turn2 = extractChatKey(
      new Headers(),
      enc({
        system: "Be concise.",
        messages: [
          { role: "user", content: "Explain pools." },
          { role: "assistant", content: "Sure..." },
          { role: "user", content: "Give an example." },
        ],
      }),
      "u1",
      "prv1",
    );
    expect(turn1?.source).toBe("message");
    expect(turn2?.chatHash).toBe(turn1?.chatHash);
  });
});

describe("pool HTTP engine: affinity, restarts, legacy addresses, per-group rests, failover, signatures, concurrency", () => {
  test("x-helm-chat never leaks upstream, affinity survives Hub restart, and moved chat does not jump back", async () => {
    const dir = makeTempDir("helm-hub-restart-");
    const seenHeaders: Headers[] = [];
    const usedTokens: string[] = [];
    let failAcc1With429 = false;

    const fakeFetch = async (req: Request): Promise<Response> => {
      seenHeaders.push(new Headers(req.headers));
      const auth = req.headers.get("authorization") ?? "";
      usedTokens.push(auth);
      if (failAcc1With429 && auth === "Bearer at_1") {
        return new Response(JSON.stringify({ error: { type: "rate_limit_error" } }), {
          status: 429,
          headers: { "retry-after": "120" },
        });
      }
      return Response.json({ id: "m1", model: "claude-sonnet-4-6", usage: { input_tokens: 50, output_tokens: 20 } });
    };

    const hub1 = makeHub({ dataDir: dir, fetch: fakeFetch });
    const user = await createUser(hub1, "ana@example.com");
    const prov = hub1.store.ensurePooledProvider("claude").provider;
    const now = new Date().toISOString();
    const a1 = hub1.store.createProviderAccount({
      providerId: prov.id,
      label: "Sub 1",
      email: "s1@example.com",
      accessToken: "at_1",
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 90 }] },
      quotaUpdatedAt: now,
    });
    const a2 = hub1.store.createProviderAccount({
      providerId: prov.id,
      label: "Sub 2",
      email: "s2@example.com",
      accessToken: "at_2",
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 50 }] },
      quotaUpdatedAt: now,
    });

    // Turn 1 picks a1 (90% > 50%).
    const r1 = await call(hub1, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_handover_42" },
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hello" }] },
    });
    expect(r1.status).toBe(200);
    expect(usedTokens.at(-1)).toBe("Bearer at_1");
    // x-helm-chat MUST NEVER be forwarded upstream!
    expect(seenHeaders.at(-1)!.get("x-helm-chat")).toBeNull();
    // Raw chat id must not be stored in SQLite (only SHA-256).
    const chatRows = hub1.store.raw.query("SELECT chat FROM hub_chat_accounts").all() as { chat: string }[];
    expect(chatRows).toHaveLength(1);
    expect(chatRows[0]!.chat).toMatch(/^[0-9a-f]{64}$/);
    expect(chatRows[0]!.chat).not.toContain("thr_handover_42");

    // Close and restart Hub on the SAME DB. Even if a2 now has MORE room, thr_handover_42 stays on a1!
    await hub1.close();
    const hub2 = makeHub({ dataDir: dir, fetch: fakeFetch });
    hub2.store.updateProviderAccountQuota(a1.id, { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 30 }] }, now);
    hub2.store.updateProviderAccountQuota(a2.id, { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 95 }] }, now);

    const r2 = await call(hub2, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_handover_42" },
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "follow-up" }] },
    });
    expect(r2.status).toBe(200);
    expect(usedTokens.at(-1)).toBe("Bearer at_1");

    // Now a1 hits 429 -> chat moves to a2.
    failAcc1With429 = true;
    const r3 = await call(hub2, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_handover_42" },
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "moved" }] },
    });
    expect(r3.status).toBe(200);
    expect(usedTokens.at(-1)).toBe("Bearer at_2");

    // Clear a1's cooldown and give a1 MORE room than a2 -> chat STAYS on a2 and does NOT jump back!
    failAcc1With429 = false;
    hub2.store.updateProviderAccount(a1.id, { cooldownUntil: null, lastError: null });
    hub2.store.updateProviderAccountQuota(a1.id, { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 99 }] }, now);
    hub2.store.updateProviderAccountQuota(a2.id, { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 20 }] }, now);

    const r4 = await call(hub2, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_handover_42" },
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "stay on a2" }] },
    });
    expect(r4.status).toBe(200);
    expect(usedTokens.at(-1)).toBe("Bearer at_2");

    // Summary shows chats count (1 on a2, 0 on a1).
    const adminList = await call(hub2, "GET", "/api/admin/providers", { key: hub2.adminKey });
    const accts = adminList.json.items[0].accounts as Json[];
    expect(accts.find((x) => x.id === a2.id)?.chats).toBe(1);
    expect(accts.find((x) => x.id === a1.id)?.chats).toBe(0);
  });

  test("legacy /p/<old-slug> address routes into pool, checks pool access, and is hidden from provider lists", async () => {
    const hub = makeHub({
      fetch: async () => Response.json({ id: "m1", model: "claude-sonnet-4-6", usage: { input_tokens: 10, output_tokens: 5 } }),
    });
    const prov = hub.store.ensurePooledProvider("claude").provider;
    hub.store.createProviderAccount({ providerId: prov.id, label: "Sub", accessToken: "at_1" });
    hub.store.raw.query("INSERT INTO hub_provider_addresses (slug, provider_id) VALUES (?, ?)").run("claude-legacy-work", prov.id);

    const allowedUser = await createUser(hub, "allowed@example.com", { allowedProviders: ["claude"] });
    const blockedUser = await createUser(hub, "blocked@example.com", { allowedProviders: ["codex"] });

    // Legacy slug works for user allowed on the pool.
    const ok = await call(hub, "POST", "/p/claude-legacy-work/v1/messages", {
      key: allowedUser.key,
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] },
    });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("x-helm-hub-provider")).toBe("claude");

    // Blocked user cannot bypass access control via legacy slug.
    const denied = await call(hub, "POST", "/p/claude-legacy-work/v1/messages", {
      key: blockedUser.key,
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] },
    });
    expect(denied.status).toBe(403);

    // Neither member nor admin lists show the legacy slug.
    const pubList = HubProviderListSchema.parse((await call(hub, "GET", "/api/providers", { key: allowedUser.key })).json);
    const admList = await call(hub, "GET", "/api/admin/providers", { key: hub.adminKey });
    expect(pubList.items.map((p) => p.slug)).toEqual(["claude"]);
    expect((admList.json.items as Json[]).map((p) => p.slug)).toEqual(["claude"]);
  });

  test("Antigravity per-model-group rest leaves Gemini usable when Claude rests, survives restart, and clears when quota shows room", async () => {
    const dir = makeTempDir("helm-hub-agy-rest-");
    let claudeRemaining = 0.0;
    const seen: { auth: string; model: string }[] = [];

    const fakeFetch = async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      const auth = req.headers.get("authorization") ?? "";
      if (url.pathname === "/v1internal:retrieveUserQuotaSummary") {
        return Response.json({
          buckets: [
            { modelId: "claude-sonnet-4-6", remainingFraction: claudeRemaining, resetTime: new Date(Date.now() + 7200_000).toISOString() },
            { modelId: "gemini-3-pro", remainingFraction: 0.9, resetTime: new Date(Date.now() + 7200_000).toISOString() },
          ],
        });
      }
      const body = JSON.parse(await req.text()) as { model: string };
      seen.push({ auth, model: body.model });
      if (body.model.includes("claude")) {
        const delay = auth === "Bearer at_1" ? "4h" : "2h";
        return Response.json(
          {
            error: {
              code: 429,
              details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", metadata: { quotaResetDelay: delay } }],
            },
          },
          { status: 429 },
        );
      }
      return Response.json({
        response: { candidates: [{ content: { parts: [{ text: "gemini-ok" }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } },
      });
    };

    const hub1 = makeHub({ dataDir: dir, fetch: fakeFetch });
    const user = await createUser(hub1, "ana@example.com");
    const prov = hub1.store.ensurePooledProvider("antigravity").provider;
    const now = new Date().toISOString();
    const a1 = hub1.store.createProviderAccount({
      providerId: prov.id,
      label: "G1",
      email: "g1@example.com",
      projectId: "proj_1",
      accessToken: "at_1",
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "claude-sonnet-4-6", remainingPercent: 80 }, { name: "gemini-3-pro", remainingPercent: 80 }] },
      quotaUpdatedAt: now,
    });
    const a2 = hub1.store.createProviderAccount({
      providerId: prov.id,
      label: "G2",
      email: "g2@example.com",
      projectId: "proj_2",
      accessToken: "at_2",
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "claude-sonnet-4-6", remainingPercent: 60 }, { name: "gemini-3-pro", remainingPercent: 60 }] },
      quotaUpdatedAt: now,
    });

    // Claude request hits 429 on a1 (4h) and a2 (2h) -> returns Hub busy with EARLIEST reset (~2h, NOT capped at 1h!).
    const claudeBusy = await call(hub1, "POST", "/p/antigravity/v1beta/models/claude-sonnet-4-6:generateContent", {
      key: user.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(claudeBusy.status).toBe(429);
    expect(claudeBusy.json.error.type).toBe("hub_busy");
    const resetDeltaMs = Date.parse(claudeBusy.json.error.resetAt) - Date.now();
    // Earliest is a2's 2h rest (~7200s), strictly > 1h and < 3h.
    expect(resetDeltaMs).toBeGreaterThan(1.9 * 3600_000);
    expect(resetDeltaMs).toBeLessThan(2.5 * 3600_000);

    // Meanwhile Gemini on the EXACT SAME accounts STILL WORKS!
    const gemOk = await call(hub1, "POST", "/p/antigravity/v1beta/models/gemini-3-pro:generateContent", {
      key: user.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(gemOk.status).toBe(200);
    expect(gemOk.json.candidates[0].content.parts[0].text).toBe("gemini-ok");

    // Admin summary exposes per-group `limits` on both accounts, with whole-account cooldownUntil still null.
    const admin1 = await call(hub1, "GET", "/api/admin/providers", { key: hub1.adminKey });
    const accts1 = admin1.json.items[0].accounts as Json[];
    for (const acc of accts1) {
      const parsed = HubProviderAccountSummarySchema.parse(acc);
      expect(parsed.cooldownUntil).toBeNull();
      expect(parsed.limits).toHaveLength(1);
      expect(parsed.limits[0]!.group).toBe("claude");
    }

    // Restart Hub -> per-group rest survives restart!
    await hub1.close();
    const hub2 = makeHub({ dataDir: dir, fetch: fakeFetch });
    const stillBusy = await call(hub2, "POST", "/p/antigravity/v1beta/models/claude-sonnet-4-6:generateContent", {
      key: user.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(stillBusy.status).toBe(429);
    expect(stillBusy.json.error.type).toBe("hub_busy");

    // Fresh quota showing room again (50%) ends the "claude" rest automatically!
    claudeRemaining = 0.5;
    await call(hub2, "POST", "/api/admin/providers/antigravity/stats/refresh", { key: hub2.adminKey });
    expect(hub2.store.listAccountLimits(a1.id)).toHaveLength(0);
    expect(hub2.store.listAccountLimits(a2.id)).toHaveLength(0);
  });

  test("signature recovery after chat moves: Claude thinking blocks and Antigravity thoughtSignature", async () => {
    const claudeBodies: Json[] = [];
    const agyBodies: Json[] = [];
    const fakeFetch = async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      const body = JSON.parse(await req.text()) as Json;

      if (url.hostname === "api.anthropic.com") {
        claudeBodies.push(body);
        const hasThinking = (body.messages as Json[]).some(
          (m) => Array.isArray(m.content) && m.content.some((b: Json) => b.type === "thinking" || b.type === "redacted_thinking"),
        );
        if (hasThinking) {
          return Response.json(
            { type: "error", error: { type: "invalid_request_error", message: "Invalid `signature` in `thinking` block" } },
            { status: 400 },
          );
        }
        return Response.json({ id: "msg_ok", model: "claude-sonnet-4-6", usage: { input_tokens: 40, output_tokens: 10 } });
      }

      if (url.pathname.includes("generateContent")) {
        agyBodies.push(body);
        const contents = (body.request?.contents ?? []) as Json[];
        const hasThoughtSig = contents.some(
          (c) => Array.isArray(c.parts) && c.parts.some((p: Json) => p.thought === true || "thoughtSignature" in p || "thought_signature" in p),
        );
        if (hasThoughtSig) {
          return Response.json(
            { error: { code: 400, message: "Unable to verify thought signature for this project." } },
            { status: 400 },
          );
        }
        return Response.json({
          response: { candidates: [{ content: { parts: [{ text: "recovered" }] } }], usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 10 } },
        });
      }

      return new Response("unexpected", { status: 500 });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const user = await createUser(hub, "ana@example.com");
    const clProv = hub.store.ensurePooledProvider("claude").provider;
    hub.store.createProviderAccount({ providerId: clProv.id, label: "C1", accessToken: "cl_at" });
    const agProv = hub.store.ensurePooledProvider("antigravity").provider;
    hub.store.createProviderAccount({ providerId: agProv.id, label: "A1", projectId: "proj_a", accessToken: "ag_at" });

    // Claude thinking + redacted_thinking stripped on retry, text preserved.
    const clRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      body: {
        model: "claude-sonnet-4-6",
        messages: [
          { role: "user", content: "hi" },
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "hmm", signature: "foreign_sig" },
              { type: "redacted_thinking", data: "opaque" },
              { type: "text", text: "hello there" },
            ],
          },
          { role: "user", content: "continue" },
        ],
      },
    });
    expect(clRes.status).toBe(200);
    expect(claudeBodies).toHaveLength(2);
    expect(claudeBodies[1]!.messages[1].content).toEqual([{ type: "text", text: "hello there" }]);

    // Antigravity thought parts dropped & thoughtSignature stripped from functionCall while keeping the functionCall itself!
    const agRes = await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-3-pro:generateContent", {
      key: user.key,
      body: {
        contents: [
          { role: "user", parts: [{ text: "run tool" }] },
          {
            role: "model",
            parts: [
              { text: "internal thought", thought: true, thoughtSignature: "sig_1" },
              { functionCall: { name: "search", args: { q: "x" } }, thoughtSignature: "sig_2" },
            ],
          },
        ],
      },
    });
    expect(agRes.status).toBe(200);
    expect(agyBodies).toHaveLength(2);
    expect(agyBodies[1]!.request.contents[1].parts).toEqual([{ functionCall: { name: "search", args: { q: "x" } } }]);
  });

  test("failover tries each account at most once on 403/5xx/402/network, never retries 400 or post-first-byte", async () => {
    const tried: string[] = [];
    const fakeFetch = async (req: Request): Promise<Response> => {
      const auth = req.headers.get("authorization") ?? "";
      tried.push(auth);
      if (auth === "Bearer at_500") return new Response("boom", { status: 500 });
      if (auth === "Bearer at_403") return new Response("forbidden", { status: 403 });
      if (auth === "Bearer at_402") return new Response("pay up", { status: 402 });
      if (auth === "Bearer at_net") throw new Error("ECONNRESET");
      if (auth === "Bearer at_400") return Response.json({ error: { message: "bad parameter" } }, { status: 400 });
      return Response.json({ id: "ok", model: "claude-sonnet-4-6", usage: { input_tokens: 10, output_tokens: 5 } });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const user = await createUser(hub, "ana@example.com");
    const prov = hub.store.ensurePooledProvider("claude").provider;
    const now = new Date().toISOString();
    const mk = (token: string, rem: number) =>
      hub.store.createProviderAccount({
        providerId: prov.id,
        label: token,
        accessToken: token,
        quota: { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: rem }] },
        quotaUpdatedAt: now,
      });
    const a500 = mk("at_500", 95);
    const a403 = mk("at_403", 90);
    const a402 = mk("at_402", 85);
    mk("at_net", 80);
    mk("at_ok", 75);

    // One request tries at most 3 accounts (R8-F4): stops after 500 -> 403 -> 402 without hitting at_net or at_ok.
    const capped = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] },
    });
    expect(capped.status).toBe(502);
    expect(tried).toEqual(["Bearer at_500", "Bearer at_403", "Bearer at_402"]);

    // With at_500, at_403, and at_402 paused, failover across network error -> at_ok succeeds within 3 accounts.
    tried.length = 0;
    hub.store.updateProviderAccount(a500.id, { disabled: true });
    hub.store.updateProviderAccount(a403.id, { disabled: true });
    hub.store.updateProviderAccount(a402.id, { disabled: true });
    const res = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.status).toBe(200);
    expect(tried).toEqual(["Bearer at_net", "Bearer at_ok"]);

    // Now test 400 from the request itself -> NEVER tries a second account!
    tried.length = 0;
    mk("at_400", 99);
    const bad = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "bad" }] },
    });
    expect(bad.status).toBe(400);
    expect(tried).toEqual(["Bearer at_400"]);
  });

  test("concurrency: live inUse, client hang-up lowers inUse, account deleted/disabled mid-flight, and Antigravity per-account OAuth refresh", async () => {
    let releaseFirstStream!: () => void;
    let firstStreamStarted!: () => void;
    const startedPromise = new Promise<void>((r) => { firstStreamStarted = r; });
    const refreshClients: { refreshToken: string; clientId: string; clientSecret: string }[] = [];

    const fakeFetch = async (req: Request): Promise<Response> => {
      const url = new URL(req.url);
      if (url.hostname === "oauth2.googleapis.com") {
        const form = new URLSearchParams(await req.text());
        refreshClients.push({
          refreshToken: form.get("refresh_token") ?? "",
          clientId: form.get("client_id") ?? "",
          clientSecret: form.get("client_secret") ?? "",
        });
        return Response.json({ access_token: `new_${form.get("refresh_token")}`, expires_in: 3600 });
      }
      if (url.pathname === "/v1/messages") {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":10}}}\n\n'));
            firstStreamStarted();
            new Promise<void>((r) => { releaseFirstStream = r; }).then(() => {
              try {
                controller.enqueue(new TextEncoder().encode('data: {"type":"message_delta","usage":{"output_tokens":5}}\n\n'));
                controller.close();
              } catch { /* cancelled */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ ok: true });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const user = await createUser(hub, "ana@example.com");
    const clProv = hub.store.ensurePooledProvider("claude").provider;
    const c1 = hub.store.createProviderAccount({ providerId: clProv.id, label: "C1", accessToken: "at_c1" });

    // Start streaming request -> inUse should be 1 while active, and drop to 0 when client hangs up!
    const res = await hub.fetch(
      new Request("http://hub.local/p/claude/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${user.key}`, "content-type": "application/json", "x-helm-chat": "thr_stream" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    await startedPromise;
    const midStatus = await call(hub, "GET", "/api/admin/providers", { key: hub.adminKey });
    expect((midStatus.json.items[0].accounts as Json[]).find((a) => a.id === c1.id)?.inUse).toBe(1);

    // Client hangs up (cancels stream reader) -> inUse immediately returns to 0!
    const reader = res.body!.getReader();
    await reader.read();
    await reader.cancel();
    const afterCancel = await call(hub, "GET", "/api/admin/providers", { key: hub.adminKey });
    expect((afterCancel.json.items[0].accounts as Json[]).find((a) => a.id === c1.id)?.inUse).toBe(0);
    releaseFirstStream();

    // Deleting an account while a request finishes does not crash and removes chat affinity cleanly.
    const res2 = await hub.fetch(
      new Request("http://hub.local/p/claude/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${user.key}`, "content-type": "application/json", "x-helm-chat": "thr_del" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    await call(hub, "DELETE", `/api/admin/providers/claude/accounts/${c1.id}`, { key: hub.adminKey });
    releaseFirstStream();
    await res2.text();
    expect(hub.store.getProviderAccount(c1.id)).toBeNull();

    // Antigravity: two accounts with different OAuth clients refresh using THEIR OWN client credentials!
    const agProv = hub.store.ensurePooledProvider("antigravity").provider;
    const ag1 = hub.store.createProviderAccount({
      providerId: agProv.id,
      label: "A1",
      accessToken: "old_1",
      refreshToken: "rt_1",
      metadata: { clientVariant: "consumer", oauthClientId: "cid_1", oauthClientSecret: "csec_1" },
    });
    const ag2 = hub.store.createProviderAccount({
      providerId: agProv.id,
      label: "A2",
      accessToken: "old_2",
      refreshToken: "rt_2",
      metadata: { clientVariant: "unified", oauthClientId: "cid_2", oauthClientSecret: "csec_2" },
    });

    // Two concurrent refreshes of ag1 execute ONCE (singleflight) with ag1's client.
    const [r1a, r1b, r2] = await Promise.all([
      call(hub, "POST", `/api/admin/providers/antigravity/accounts/${ag1.id}/refresh`, { key: hub.adminKey }),
      call(hub, "POST", `/api/admin/providers/antigravity/accounts/${ag1.id}/refresh`, { key: hub.adminKey }),
      call(hub, "POST", `/api/admin/providers/antigravity/accounts/${ag2.id}/refresh`, { key: hub.adminKey }),
    ]);
    expect([r1a.status, r1b.status, r2.status]).toEqual([200, 200, 200]);
    expect(refreshClients).toEqual([
      { refreshToken: "rt_1", clientId: "cid_1", clientSecret: "csec_1" },
      { refreshToken: "rt_2", clientId: "cid_2", clientSecret: "csec_2" },
    ]);
    expect(r1a.text + r2.text).not.toContain("csec_1");
    expect(r1a.text + r2.text).not.toContain("csec_2");
  });

  test("usage analytics includes per-account breakdown within a provider", async () => {
    const hub = makeHub();
    const user = await createUser(hub, "ana@example.com");
    const prov = hub.store.ensurePooledProvider("codex").provider;
    const a1 = hub.store.createProviderAccount({ providerId: prov.id, label: "Work", email: "work@example.com", accessToken: "t1" });
    const a2 = hub.store.createProviderAccount({ providerId: prov.id, label: "Personal", email: "pers@example.com", accessToken: "t2" });

    hub.store.logUsage({
      userId: user.userId,
      kind: "llm",
      provider: "codex",
      accountId: a1.id,
      model: "gpt-5.3-codex",
      inputTokens: 1000,
      outputTokens: 200,
      audioSeconds: 0,
      estimatedCostUsd: 0.05,
    });
    hub.store.logUsage({
      userId: user.userId,
      kind: "llm",
      provider: "codex",
      accountId: a2.id,
      model: "gpt-5.3-codex",
      inputTokens: 400,
      outputTokens: 100,
      audioSeconds: 0,
      estimatedCostUsd: 0.02,
    });

    const res = await call(hub, "GET", "/api/usage/analytics", { key: hub.adminKey });
    expect(res.status).toBe(200);
    const parsed = HubUsageAnalyticsSchema.parse(res.json);
    expect(parsed.byAccount).toHaveLength(2);
    expect(parsed.byAccount![0]).toMatchObject({
      provider: "codex",
      accountId: a1.id,
      accountLabel: "Work",
      accountEmail: "work@example.com",
      inputTokens: 1000,
    });
    expect(parsed.byAccount![1]).toMatchObject({
      provider: "codex",
      accountId: a2.id,
      accountLabel: "Personal",
      inputTokens: 400,
    });
  });

  test("refuses creating or renaming an openai_compatible server to a legacy address or pooled provider name", async () => {
    const hub = makeHub();
    // Even BEFORE claude/codex/antigravity rows exist, their canonical names are reserved!
    for (const reserved of ["claude", "codex", "antigravity"]) {
      const res = await call(hub, "POST", "/api/admin/providers", {
        key: hub.adminKey,
        body: {
          slug: reserved,
          name: "Custom Server",
          type: "openai_compatible",
          config: { baseUrl: "https://evil.example/v1", apiKey: "sk-evil" },
        },
      });
      expect(res.status).toBe(409);
      expect(String(res.json.error)).toContain(`/p/${reserved}`);
      expect(String(res.json.error)).toMatch(/reserved/i);
    }

    // Add a legacy address in hub_provider_addresses for codex.
    const codex = hub.store.ensurePooledProvider("codex").provider;
    hub.store.raw.query("INSERT INTO hub_provider_addresses (slug, provider_id) VALUES (?, ?)").run("codex-work", codex.id);

    // Creating openai_compatible with a legacy slug is refused with plain words.
    const createLegacy = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: {
        slug: "codex-work",
        name: "Hijack",
        type: "openai_compatible",
        config: { baseUrl: "https://evil.example/v1", apiKey: "sk-evil" },
      },
    });
    expect(createLegacy.status).toBe(409);
    expect(String(createLegacy.json.error)).toContain("/p/codex-work");
    expect(String(createLegacy.json.error)).toContain("Codex");

    // Creating with a clean slug succeeds, then renaming to a legacy slug OR pooled name is refused.
    const ok = await call(hub, "POST", "/api/admin/providers", {
      key: hub.adminKey,
      body: {
        slug: "my-vllm",
        name: "My vLLM",
        type: "openai_compatible",
        config: { baseUrl: "https://vllm.example/v1", apiKey: "sk-vllm" },
      },
    });
    expect(ok.status).toBe(201);

    const renameToLegacy = await call(hub, "PATCH", "/api/admin/providers/my-vllm", {
      key: hub.adminKey,
      body: { slug: "codex-work" },
    });
    expect(renameToLegacy.status).toBe(409);
    expect(String(renameToLegacy.json.error)).toContain("/p/codex-work");

    const renameToPooled = await call(hub, "PATCH", "/api/admin/providers/my-vllm", {
      key: hub.adminKey,
      body: { slug: "claude" },
    });
    expect(renameToPooled.status).toBe(409);
    expect(String(renameToPooled.json.error)).toContain("/p/claude");
  });

  test("5 concurrent first requests of one new chat share one reserved account; 2 new chats still balance; failed account gives up reservation", async () => {
    let releaseBatch!: () => void;
    let batchGate = new Promise<void>((r) => { releaseBatch = r; });
    let failFirstAccount = false;
    const seenByChat = new Map<string, string[]>();

    const fakeFetch = async (req: Request): Promise<Response> => {
      const auth = req.headers.get("authorization") ?? "";
      const body = JSON.parse(await req.text()) as { messages: { content: string }[] };
      const tag = body.messages[0]?.content ?? "unknown";
      const list = seenByChat.get(tag) ?? [];
      list.push(auth);
      seenByChat.set(tag, list);
      await batchGate;
      if (failFirstAccount && auth === "Bearer at_1") {
        return new Response(JSON.stringify({ error: { type: "rate_limit_error" } }), {
          status: 429,
          headers: { "retry-after": "300" },
        });
      }
      return Response.json({ id: "m", model: "claude-sonnet-4-6", usage: { input_tokens: 20, output_tokens: 10 } });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const user = await createUser(hub, "ana@example.com");
    const prov = hub.store.ensurePooledProvider("claude").provider;
    const now = new Date().toISOString();
    for (const [tok, rem] of [["at_1", 90], ["at_2", 90], ["at_3", 90]] as const) {
      hub.store.createProviderAccount({
        providerId: prov.id,
        label: tok,
        accessToken: tok,
        quota: { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: rem }] },
        quotaUpdatedAt: now,
      });
    }

    // 1. Fire 5 concurrent first requests of ONE new chat (`thr_five`) across 3 equal accounts -> all 5 hit the SAME account!
    const five = Array.from({ length: 5 }, () =>
      call(hub, "POST", "/p/claude/v1/messages", {
        key: user.key,
        headers: { "x-helm-chat": "thr_five" },
        body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "same-chat" }] },
      }),
    );
    await Bun.sleep(20);
    releaseBatch();
    const resFive = await Promise.all(five);
    expect(resFive.every((r) => r.status === 200)).toBe(true);
    const sameChatTokens = seenByChat.get("same-chat") ?? [];
    expect(sameChatTokens).toHaveLength(5);
    expect(new Set(sameChatTokens).size).toBe(1);

    // 2. Fire 2 concurrent first requests of TWO DIFFERENT new chats -> land on 2 DIFFERENT accounts (balanced)!
    batchGate = new Promise<void>((r) => { releaseBatch = r; });
    const two = [
      call(hub, "POST", "/p/claude/v1/messages", {
        key: user.key,
        headers: { "x-helm-chat": "thr_bal_a" },
        body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "bal-a" }] },
      }),
      call(hub, "POST", "/p/claude/v1/messages", {
        key: user.key,
        headers: { "x-helm-chat": "thr_bal_b" },
        body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "bal-b" }] },
      }),
    ];
    await Bun.sleep(20);
    releaseBatch();
    const resTwo = await Promise.all(two);
    expect(resTwo.every((r) => r.status === 200)).toBe(true);
    expect(seenByChat.get("bal-a")?.[0]).not.toBe(seenByChat.get("bal-b")?.[0]);

    // 3. When the reserved account fails (429), it gives up the reservation and fails over cleanly!
    failFirstAccount = true;
    // Give at_1 the highest room so a fresh chat reserves at_1 first, then fails over to another account.
    const a1 = hub.store.listProviderAccounts(prov.id).find((a) => a.accessToken === "at_1")!;
    hub.store.updateProviderAccountQuota(a1.id, { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 99 }] }, now);
    batchGate = Promise.resolve();
    const failOverRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_fail_reserve" },
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "fail-reserve" }] },
    });
    expect(failOverRes.status).toBe(200);
    const failAttempts = seenByChat.get("fail-reserve") ?? [];
    expect(failAttempts[0]).toBe("Bearer at_1");
    expect(failAttempts[1]).not.toBe("Bearer at_1");
    // Follow-up stays on the new account (not stuck on failed at_1).
    const followUp = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_fail_reserve" },
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "fail-reserve-2" }] },
    });
    expect(followUp.status).toBe(200);
    expect(seenByChat.get("fail-reserve-2")).toEqual([failAttempts[1]!]);
  });

  test("client hanging up mid-stream counts as an answer of that account (chat stays) and never marks the account failed", async () => {
    let releaseStream!: () => void;
    const usedTokens: string[] = [];

    const fakeFetch = async (req: Request): Promise<Response> => {
      usedTokens.push(req.headers.get("authorization") ?? "");
      const body = JSON.parse(await req.text()) as { stream?: boolean };
      if (body.stream) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":50}}}\n\n'));
            new Promise<void>((r) => { releaseStream = r; }).then(() => {
              try {
                controller.enqueue(new TextEncoder().encode('data: {"type":"message_delta","usage":{"output_tokens":20}}\n\n'));
                controller.close();
              } catch { /* cancelled */ }
            });
          },
        });
        return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
      }
      return Response.json({ id: "m2", model: "claude-sonnet-4-6", usage: { input_tokens: 10, output_tokens: 5 } });
    };

    const hub = makeHub({ fetch: fakeFetch });
    const user = await createUser(hub, "ana@example.com");
    const prov = hub.store.ensurePooledProvider("claude").provider;
    const now = new Date().toISOString();
    const a1 = hub.store.createProviderAccount({
      providerId: prov.id,
      label: "A1",
      accessToken: "at_hangup_1",
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 90 }] },
      quotaUpdatedAt: now,
    });
    const a2 = hub.store.createProviderAccount({
      providerId: prov.id,
      label: "A2",
      accessToken: "at_hangup_2",
      quota: { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 50 }] },
      quotaUpdatedAt: now,
    });

    const res = await hub.fetch(
      new Request("http://hub.local/p/claude/v1/messages", {
        method: "POST",
        headers: { authorization: `Bearer ${user.key}`, "content-type": "application/json", "x-helm-chat": "thr_hangup" },
        body: JSON.stringify({ model: "claude-sonnet-4-6", stream: true, messages: [{ role: "user", content: "hi" }] }),
      }),
    );
    const reader = res.body!.getReader();
    await reader.read();
    // Hang up mid-stream!
    await reader.cancel();
    releaseStream();

    // Account a1 has ZERO error, ZERO cooldown, and inUse back to 0!
    const a1After = hub.store.getProviderAccount(a1.id)!;
    expect(a1After.lastError).toBeNull();
    expect(a1After.cooldownUntil).toBeNull();
    const admin = await call(hub, "GET", "/api/admin/providers", { key: hub.adminKey });
    expect((admin.json.items[0].accounts as Json[]).find((x) => x.id === a1.id)?.inUse).toBe(0);

    // Even if a2 now has MORE room, the follow-up turn of thr_hangup STAYS on a1!
    hub.store.updateProviderAccountQuota(a1.id, { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 20 }] }, now);
    hub.store.updateProviderAccountQuota(a2.id, { fetchedAt: now, source: "poll", windows: [{ name: "5h", remainingPercent: 95 }] }, now);
    const followUp = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_hangup" },
      body: { model: "claude-sonnet-4-6", stream: false, messages: [{ role: "user", content: "next" }] },
    });
    expect(followUp.status).toBe(200);
    expect(usedTokens).toEqual(["Bearer at_hangup_1", "Bearer at_hangup_1"]);
  });
});

describe("Round 8 security hardening (R8-F1..R8-F5)", () => {
  test("F1 People page shows '<Provider>: not allowed since the accounts were joined' with checkbox to allow it", async () => {
    const hub = makeHub();
    const prov = hub.store.createProvider({ slug: "codex", name: "Codex", type: "codex", enabled: true });
    hub.store.raw.query("INSERT INTO hub_provider_addresses (slug, provider_id) VALUES (?, ?)").run("codex-sandbox", prov.id);
    const alice = await createUser(hub, "alice@example.com", { allowedProviders: ["codex-sandbox"] });

    const adminRes = await call(hub, "GET", "/api/admin/users", { key: hub.adminKey });
    expect(adminRes.status).toBe(200);
    expect(adminRes.json.joinedAddresses).toEqual({ "codex-sandbox": "codex" });

    const P = loadPeopleDashboard();
    const helpers = { esc: (s: unknown) => String(s ?? "") };
    const blocked = P.joinedBlockedProviders(["codex-sandbox"], adminRes.json.joinedAddresses as Record<string, string>);
    expect(blocked).toEqual([{ slug: "codex", name: "Codex" }]);

    // Legacy dead slug is not listed as allowed, and does not become a bogus checkbox.
    expect(P.providerNames(["codex-sandbox"], [], adminRes.json.joinedAddresses as Record<string, string>)).toBe("");
    const html = P.providerCheckboxes([], ["codex-sandbox"], "data-prov-check-for", alice.userId, helpers, adminRes.json.joinedAddresses as Record<string, string>);
    expect(html).toContain("Codex: not allowed since the accounts were joined");
    expect(html).toContain('value="codex"');
    expect(html).not.toContain('value="codex" checked');
    expect(html).not.toContain('value="codex-sandbox"');

    // Once admin checks Codex and saves, the notice disappears and access works.
    const patchRes = await call(hub, "PATCH", `/api/admin/users/${alice.userId}`, {
      key: hub.adminKey,
      body: { allowedProviders: ["codex"] },
    });
    expect(patchRes.status).toBe(200);
    expect(P.joinedBlockedProviders(["codex"], adminRes.json.joinedAddresses as Record<string, string>)).toEqual([]);
  });

  test("F2 rest caps (1h free text, 8d structured), request-dependent 429 never rests, and >15m rests recheck once per 15m", async () => {
    const t0 = Date.parse("2026-06-01T12:00:00.000Z");

    // Free text capped at 1 hour; structured capped at 8 days.
    const freeText = parseRestDecision({
      providerType: "claude",
      model: "claude-sonnet-4-6",
      headers: new Headers(),
      bodyText: JSON.stringify({ error: { message: "Please retry in 29d" } }),
      nowMs: t0,
    });
    expect(Date.parse(freeText.until) - t0).toBe(MAX_FREE_TEXT_REST_MS);

    const structured4d = parseRestDecision({
      providerType: "codex",
      headers: new Headers({ "retry-after": String(4 * 86_400) }),
      nowMs: t0,
    });
    expect(Date.parse(structured4d.until) - t0).toBe(4 * 86_400_000);

    const structured30d = parseRestDecision({
      providerType: "codex",
      headers: new Headers({ "retry-after": String(30 * 86_400) }),
      nowMs: t0,
    });
    expect(Date.parse(structured30d.until) - t0).toBe(MAX_STRUCTURED_REST_MS);

    // Request-dependent limit messages never rest accounts.
    expect(isRequestDependentLimitError(JSON.stringify({ error: { message: "Prompt is too long: 250000 tokens > 200000 maximum" } }))).toBe(true);
    expect(isRequestDependentLimitError(JSON.stringify({ error: { code: "request_too_large", message: "Request too large for gpt-5.3-codex" } }))).toBe(true);
    expect(isRequestDependentLimitError(JSON.stringify({ error: { message: "Unknown model: foo-bar-99" } }))).toBe(true);
    expect(isRequestDependentLimitError(JSON.stringify({ error: { message: "Rate limit exceeded, retry after 30s" } }))).toBe(false);

    // Pure 15-minute recheck gate.
    const restingAcc = fakeAccount({
      id: "acc_rest",
      cooldownUntil: new Date(t0 + 2 * 3_600_000).toISOString(),
      quotaUpdatedAt: new Date(t0).toISOString(),
    });
    expect(shouldRecheckLongRest(restingAcc, [], t0 + 10 * 60_000)).toBe(false);
    expect(shouldRecheckLongRest(restingAcc, [], t0 + REST_RECHECK_INTERVAL_MS)).toBe(true);
    expect(shouldRecheckLongRest(restingAcc, [], t0 + REST_RECHECK_INTERVAL_MS + 1000, t0 + REST_RECHECK_INTERVAL_MS)).toBe(false);
    // Short 5-minute rest is not rechecked.
    const shortRestAcc = fakeAccount({
      id: "acc_short",
      cooldownUntil: new Date(t0 + 5 * 60_000).toISOString(),
      quotaUpdatedAt: new Date(t0 - 30 * 60_000).toISOString(),
    });
    expect(shouldRecheckLongRest(shortRestAcc, [], t0)).toBe(false);

    // Live check: >15m rest polls quota at most once per 15m and ends early when room returns.
    let quotaPolls = 0;
    let roomAvailable = false;
    const hub = makeHub({
      fetch: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("/api/oauth/usage")) {
          quotaPolls++;
          return new Response(
            JSON.stringify({
              five_hour: { utilization: roomAvailable ? 20 : 100, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: { message: "Prompt is too long" } }), {
          status: 429,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const user = await createUser(hub, "f2@example.com");
    const prov = hub.store.createProvider({ slug: "claude", name: "Claude", type: "claude", enabled: true });
    const acc1 = hub.store.createProviderAccount({
      providerId: prov.id,
      kind: "subscription",
      label: "C1",
      accessToken: "at_f2",
      refreshToken: "rt_f2",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });

    // Prompt-too-long 429 does NOT rest acc1.
    const longPromptRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "huge" }] },
    });
    expect(longPromptRes.status).toBe(429);
    expect(hub.store.getProviderAccount(acc1.id)?.cooldownUntil).toBeNull();

    // Put acc1 on a 2-hour rest, then simulate 15-minute rechecks.
    const now = Date.now();
    hub.store.markProviderAccountError(acc1.id, "HTTP 429 rate limited", new Date(now + 2 * 3_600_000).toISOString());
    hub.ctx.recheckRestingAccounts?.(now);
    await Bun.sleep(30);
    expect(quotaPolls).toBe(1);
    expect(hub.store.getProviderAccount(acc1.id)?.cooldownUntil).not.toBeNull();

    // Within 15 minutes: must NOT poll again!
    hub.ctx.recheckRestingAccounts?.(now + 5 * 60_000);
    await Bun.sleep(30);
    expect(quotaPolls).toBe(1);

    // After 15 minutes with room available: polls once and clears the rest early!
    roomAvailable = true;
    hub.ctx.recheckRestingAccounts?.(now + REST_RECHECK_INTERVAL_MS + 1_000);
    await Bun.sleep(30);
    expect(quotaPolls).toBe(2);
    expect(hub.store.getProviderAccount(acc1.id)?.cooldownUntil).toBeNull();
  });

  test("F4 caps foreground calls at 6 across refresh + fallback + model lookup and shares/rate-limits background polls", async () => {
    let fgCalls = 0;
    let pollCalls = 0;
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((r) => {
      releasePoll = r;
    });

    const hub = makeHub({
      fetch: async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        if (url.includes("/api/oauth/usage")) {
          pollCalls++;
          await pollGate;
          return new Response(
            JSON.stringify({ five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3_600_000).toISOString() } }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        fgCalls++;
        if (url.includes("/v1/oauth/token")) {
          return new Response(
            JSON.stringify({ access_token: "at_fresh", refresh_token: "rt_fresh", expires_in: 3600 }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: { message: "bad gateway" } }), {
          status: 502,
          headers: { "content-type": "application/json" },
        });
      },
    });
    const user = await createUser(hub, "f4@example.com");
    const prov = hub.store.createProvider({ slug: "claude", name: "Claude", type: "claude", enabled: true });
    // 5 accounts with expired tokens: each account costs 1 refresh + 1 message = 2 calls -> 3 accounts = 6 calls max!
    for (let i = 0; i < 5; i++) {
      hub.store.createProviderAccount({
        providerId: prov.id,
        kind: "subscription",
        label: `C${i}`,
        email: `c${i}@example.com`,
        accessToken: `at_old_${i}`,
        refreshToken: `rt_old_${i}`,
        expiresAt: "2020-01-01T00:00:00.000Z",
        quota: { fetchedAt: new Date().toISOString(), source: "poll", windows: [{ name: "5h", remainingPercent: 90 }] },
        quotaUpdatedAt: new Date().toISOString(),
      });
    }

    const res = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.status).toBe(502);
    expect(fgCalls).toBeLessThanOrEqual(6);

    // Shared in-flight quota poll + 1/min/account rate limit: two concurrent stats calls trigger only ONE upstream poll per account.
    const claude2 = hub.store.getProviderByType("claude")!;
    const acc0 = hub.store.listProviderAccounts(claude2.id)[0]!;
    hub.store.updateProviderAccount(acc0.id, { disabled: false, cooldownUntil: null, lastError: null });
    for (const a of hub.store.listProviderAccounts(claude2.id).slice(1)) {
      hub.store.deleteProviderAccount(a.id);
    }
    const p1 = call(hub, "GET", "/api/admin/providers/stats?refresh=1", { key: hub.adminKey });
    const p2 = call(hub, "GET", "/api/admin/providers/stats?refresh=1", { key: hub.adminKey });
    await Bun.sleep(20);
    releasePoll();
    await Promise.all([p1, p2]);
    expect(pollCalls).toBe(1);
  });

  test("F5 strips every incoming vendor account/organization/project header across all four provider types", () => {
    const hostileHeaders: Record<string, string> = {
      "content-type": "application/json",
      "chatgpt-account-id": "spoof-chatgpt-acct",
      "chatgpt-session-token": "spoof-chatgpt-sess",
      "openai-organization": "org-spoof",
      "openai-project": "proj-spoof",
      "anthropic-organization-id": "ant-org-spoof",
      "anthropic-workspace-id": "ant-ws-spoof",
      "x-goog-user-project": "gcp-spoof",
      "x-goog-project-id": "gcp-id-spoof",
      "x-cloud-project": "cloud-spoof",
      "x-aicode-account-track": "business",
      "x-organization-id": "gen-org",
      "x-account-id": "gen-acct",
      "x-workspace-id": "gen-ws",
      "x-project-id": "gen-proj",
    };
    const allChecked = [...STRIPPED_VENDOR_IDENTITY_HEADERS, "chatgpt-account-id", "chatgpt-session-token"];

    const claudeSub = buildClaudeForwardRequest({
      path: "/v1/messages",
      method: "POST",
      incomingHeaders: hostileHeaders,
      bodyBytes: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
      accessToken: "at_cl",
    });
    const claudeKey = buildClaudeApiKeyRequest({
      path: "/v1/messages",
      method: "POST",
      incomingHeaders: hostileHeaders,
      bodyBytes: JSON.stringify({ model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] }),
      apiKey: "sk-ant-api-real",
    });
    const codexSub = buildCodexForwardRequest({
      path: "/v1/responses",
      method: "POST",
      incomingHeaders: hostileHeaders,
      bodyBytes: JSON.stringify({ model: "gpt-5.3-codex", input: "hi" }),
      accessToken: "at_cx",
      accountId: undefined,
    });
    const codexKey = buildCodexApiKeyRequest({
      path: "/v1/responses",
      method: "POST",
      incomingHeaders: hostileHeaders,
      bodyBytes: JSON.stringify({ model: "gpt-5.3-codex", input: "hi" }),
      apiKey: "sk-openai-real",
    });
    const agy = buildAntigravityForwardRequest({
      path: "/v1beta/models/gemini-2.5-pro:generateContent",
      method: "POST",
      incomingHeaders: hostileHeaders,
      bodyBytes: JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hi" }] }] }),
      accessToken: "at_agy",
      projectId: "proj-real",
    });
    const compat = buildOpenAiCompatForwardRequest({
      path: "/v1/chat/completions",
      method: "POST",
      incomingHeaders: hostileHeaders,
      bodyBytes: JSON.stringify({ model: "llama-3", messages: [{ role: "user", content: "hi" }] }),
      config: { baseUrl: "https://vllm.example/v1", apiKey: "sk-vllm" },
    });

    for (const plan of [claudeSub, claudeKey, codexSub, codexKey, agy, compat]) {
      for (const h of allChecked) {
        expect(plan.headers.get(h)).toBeNull();
      }
    }
    // When Codex pool account has its own accountId, that one is set (never the caller's spoofed one).
    const codexWithAcct = buildCodexForwardRequest({
      path: "/v1/responses",
      method: "POST",
      incomingHeaders: hostileHeaders,
      bodyBytes: JSON.stringify({ model: "gpt-5.3-codex", input: "hi" }),
      accessToken: "at_cx",
      accountId: "ws_real_pool_id",
    });
    expect(codexWithAcct.headers.get("chatgpt-account-id")).toBe("ws_real_pool_id");
    expect(codexWithAcct.headers.get("chatgpt-session-token")).toBeNull();
  });
});

describe("Round 11 class-level security & resilience hardening (R11-F1..F10)", () => {
  test("F1 automatic GET route crawler: NO member-reachable GET route leaks planted account ids, labels, emails, or pool counts", async () => {
    const hub = makeHub({
      fetch: async () =>
        Response.json({
          id: "msg_1",
          model: "claude-sonnet-4-6",
          content: [{ type: "text", text: "ok" }],
          usage: { input_tokens: 15, output_tokens: 10 },
        }),
    });
    const { provider: claude } = hub.store.ensurePooledProvider("claude");
    const acc1 = hub.store.createProviderAccount({
      providerId: claude.id,
      kind: "subscription",
      label: "SENTINEL_LABEL_ALPHA",
      email: "sentinel-alpha@secret.corp.test",
      accountId: "org_sentinel_alpha_77",
      projectId: "proj_sentinel_alpha_88",
      accessToken: "at_sentinel_alpha",
      refreshToken: "rt_sentinel_alpha",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const acc2 = hub.store.createProviderAccount({
      providerId: claude.id,
      kind: "subscription",
      label: "SENTINEL_LABEL_BETA",
      email: "sentinel-beta@secret.corp.test",
      accountId: "org_sentinel_beta_99",
      accessToken: "at_sentinel_beta",
      refreshToken: "rt_sentinel_beta",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    hub.store.markProviderAccountError(acc2.id, "SENTINEL_ERR_ORG_991");

    const member = await createUser(hub, "member@example.com");
    // Generate usage & chat affinity so usage/logs/analytics have real rows pointing to acc1.
    const chatRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: member.key,
      headers: { "x-helm-chat": "thr_crawl_1" },
      body: { model: "claude-sonnet-4-6", max_tokens: 16, messages: [{ role: "user", content: "hi" }] },
    });
    expect(chatRes.status).toBe(200);

    const sentinels = [
      acc1.id,
      acc2.id,
      "SENTINEL_LABEL_ALPHA",
      "SENTINEL_LABEL_BETA",
      "sentinel-alpha@secret.corp.test",
      "sentinel-beta@secret.corp.test",
      "org_sentinel_alpha_77",
      "org_sentinel_beta_99",
      "proj_sentinel_alpha_88",
      "SENTINEL_ERR_ORG_991",
      "at_sentinel_alpha",
      "rt_sentinel_alpha",
    ];

    // Dynamically discover EVERY GET route registered on the Hub so new routes are covered automatically.
    const getPaths = new Set<string>();
    for (const r of hub.app.routes) {
      if (r.method !== "GET" && r.method !== "ALL") continue;
      if (r.path.startsWith("/p/") || r.path.startsWith("/proxy/") || r.path.startsWith("/download/")) continue;
      if (r.path.includes("*")) continue;
      const concrete = r.path
        .replace(/:id\b/g, claude.id)
        .replace(/:accountId\b/g, acc1.id)
        .replace(/:keyId\b/g, "key_none")
        .replace(/:number\b/g, "1")
        .replace(/:ref\b/g, "1")
        .replace(/:hash\b/g, "0000")
        .replace(/:token\b/g, "tok_none")
        .replace(/:[a-zA-Z0-9_]+/g, "sample");
      getPaths.add(concrete);
    }
    expect(getPaths.size).toBeGreaterThanOrEqual(20);

    for (const path of getPaths) {
      const res = await hub.fetch(
        new Request(`https://hub.test${path}`, {
          method: "GET",
          headers: { authorization: `Bearer ${member.key}` },
        }),
      );
      const text = await res.text();
      for (const s of sentinels) {
        expect(text.includes(s), `GET ${path} (HTTP ${res.status}) leaked sentinel ${s}`).toBe(false);
      }
      // Member responses must never expose pool account counts or per-account breakdowns.
      if (path === "/api/providers" || path === "/api/usage" || path === "/api/usage/analytics" || path === "/api/usage/logs") {
        expect(res.status).toBe(200);
        expect(text).not.toContain("accountCount");
        expect(text).not.toContain("activeAccountCount");
        expect(text).not.toContain("byAccount");
        expect(text).not.toContain("accountId");
      }
    }
  });

  test("F2 single vendor error exit: preserves Claude/Codex/Antigravity/OpenAI-compat shapes, Retry-After, keeps original on admin page, and never leaks raw body (including post-400-retry)", async () => {
    const rawSecret = "ORG_SECRET_BILLING_8831 project=corp-prod-secret";
    let claudeCalls = 0;
    const hub = makeHub({
      fetch: async (req) => {
        const url = req.url;
        if (url.includes("anthropic.com")) {
          claudeCalls++;
          if (claudeCalls === 1) {
            // Foreign thinking signature on 400 -> triggers strip+retry, and retry returns 401 with secret org text!
            return Response.json(
              { type: "error", error: { type: "invalid_request_error", message: `Invalid signature in thinking block (${rawSecret})` } },
              { status: 400 },
            );
          }
          return Response.json(
            { type: "error", error: { type: "authentication_error", message: `Auth denied: ${rawSecret}` } },
            { status: 401 },
          );
        }
        if (url.includes("chatgpt.com")) {
          return new Response(
            JSON.stringify({ error: { type: "rate_limit_error", message: `Codex limit: ${rawSecret}` } }),
            { status: 429, headers: { "content-type": "application/json", "retry-after": "90" } },
          );
        }
        if (url.includes("cloudcode-pa")) {
          return Response.json(
            { error: { code: 503, status: "UNAVAILABLE", message: `GCP backend ${rawSecret}` } },
            { status: 503, headers: { "retry-after": "45" } },
          );
        }
        return Response.json(
          { error: { type: "server_error", message: `Compat upstream ${rawSecret}` } },
          { status: 500 },
        );
      },
    });
    const claude = hub.store.ensurePooledProvider("claude").provider;
    const clAcc = hub.store.createProviderAccount({
      providerId: claude.id,
      kind: "subscription",
      label: "CL",
      accessToken: "at_cl",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const codex = hub.store.ensurePooledProvider("codex").provider;
    const cxAcc = hub.store.createProviderAccount({
      providerId: codex.id,
      kind: "subscription",
      label: "CX",
      accessToken: "at_cx",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    const agy = hub.store.ensurePooledProvider("antigravity").provider;
    const agAcc = hub.store.createProviderAccount({
      providerId: agy.id,
      kind: "subscription",
      label: "AG",
      projectId: "proj-1",
      accessToken: "at_ag",
      expiresAt: "2028-01-01T00:00:00.000Z",
    });
    hub.store.createProvider({
      slug: "my-vllm",
      name: "My vLLM",
      type: "openai_compatible",
      enabled: true,
      config: { baseUrl: "https://vllm.example/v1", apiKey: "sk-vllm" },
    });

    const user = await createUser(hub, "member@example.com");

    // 1. Claude post-400-retry -> 401 -> 502 with Anthropic shape, no raw body, original stored for admin.
    const clRes = await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      body: {
        model: "claude-sonnet-4-6",
        messages: [
          { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "foreign" }, { type: "text", text: "a" }] },
          { role: "user", content: "next" },
        ],
      },
    });
    expect(clRes.status).toBe(502);
    expect(clRes.json).toMatchObject({ type: "error", error: { type: "hub_account_refused" } });
    expect(clRes.text).not.toContain(rawSecret);
    expect(hub.store.getProviderAccount(clAcc.id)?.lastError).toContain("ORG_SECRET_BILLING_8831");

    // 2. Codex 429 -> Codex `usage_limit_reached` shape + Retry-After, no raw body, original stored for admin.
    const cxRes = await call(hub, "POST", "/p/codex/v1/responses", {
      key: user.key,
      body: { model: "gpt-5.3-codex", input: "hi" },
    });
    expect(cxRes.status).toBe(429);
    expect(cxRes.json).toMatchObject({ error: { type: "usage_limit_reached" } });
    expect(Number(cxRes.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(cxRes.text).not.toContain(rawSecret);
    expect(hub.store.getProviderAccount(cxAcc.id)?.lastError).toContain("ORG_SECRET_BILLING_8831");

    // 3. Antigravity 503 -> Google `{ error: { code, status, message } }` shape + Retry-After, no raw body, original on admin.
    const agRes = await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
      key: user.key,
      body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
    });
    expect(agRes.status).toBe(503);
    expect(agRes.json).toMatchObject({ error: { code: 503, status: "UNAVAILABLE" } });
    expect(agRes.headers.get("retry-after")).toBe("45");
    expect(agRes.text).not.toContain(rawSecret);
    expect(hub.store.getProviderAccount(agAcc.id)?.lastError).toContain("ORG_SECRET_BILLING_8831");

    // 4. OpenAI-compatible 500 -> OpenAI `{ error: { type, code, message } }` shape, no raw body.
    const coRes = await call(hub, "POST", "/p/my-vllm/v1/chat/completions", {
      key: user.key,
      body: { model: "llama", messages: [{ role: "user", content: "hi" }] },
    });
    expect(coRes.status).toBe(500);
    expect(coRes.json).toMatchObject({ error: { type: "api_error", code: "api_error" } });
    expect(coRes.text).not.toContain(rawSecret);
  });

  test("F5 & F7: background quota polls run only on the Hub timer (never on requests), and count_tokens/input_tokens/models never touch chat affinity or balance", async () => {
    let usagePollCalls = 0;
    let inferenceCalls = 0;
    const hub = makeHub({
      fetch: async (req) => {
        if (req.url.includes("/api/oauth/usage")) {
          usagePollCalls++;
          return Response.json({ five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3_600_000).toISOString() } });
        }
        inferenceCalls++;
        if (req.url.includes("/count_tokens")) return Response.json({ input_tokens: 5 });
        if (req.url.includes("/v1/models")) return Response.json({ data: [{ id: "claude-sonnet-4-6" }] });
        return Response.json({ id: "m1", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } });
      },
    });
    const claude = hub.store.ensurePooledProvider("claude").provider;
    for (let i = 0; i < 2; i++) {
      hub.store.createProviderAccount({
        providerId: claude.id,
        kind: "subscription",
        label: `S${i}`,
        email: `s${i}@example.com`,
        accessToken: `at_s${i}`,
        expiresAt: "2028-01-01T00:00:00.000Z",
      });
    }
    const user = await createUser(hub, "u@example.com");

    // 1. Utility requests (count_tokens & GET /models) trigger ZERO background polls and write ZERO chat affinity rows.
    await call(hub, "POST", "/p/claude/v1/messages/count_tokens", {
      key: user.key,
      headers: { "x-helm-chat": "thr_util_1" },
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "hi" }] },
    });
    await call(hub, "GET", "/p/claude/v1/models", { key: user.key });
    await Bun.sleep(30);
    expect(usagePollCalls).toBe(0);
    expect(
      (hub.store.raw.query("SELECT COUNT(*) AS n FROM hub_chat_accounts WHERE user_id = ?").get(user.userId) as { n: number }).n,
    ).toBe(0);

    // 2. Normal request also triggers ZERO background polls directly.
    await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_real_1" },
      body: { model: "claude-sonnet-4-6", max_tokens: 8, messages: [{ role: "user", content: "hi" }] },
    });
    await Bun.sleep(30);
    expect(usagePollCalls).toBe(0);
    expect(inferenceCalls).toBe(3);

    // 3. Hub's own timer (`runBackgroundPoolChecks`) refreshes both stale accounts once (and rate-limits repeats within 1 min).
    const now = Date.now();
    hub.ctx.runBackgroundPoolChecks?.(now);
    await Bun.sleep(40);
    expect(usagePollCalls).toBe(2);
    hub.ctx.runBackgroundPoolChecks?.(now + 10_000);
    await Bun.sleep(30);
    expect(usagePollCalls).toBe(2);
  });

  test("F8 & F9: deleting or disabling an account at EVERY await in the request path fails over or returns a plain error and logs usage exactly once", async () => {
    type Phase =
      | "proactive_refresh"
      | "agy_project_discovery"
      | "upstream_500"
      | "upstream_200"
      | "retry_401_refresh"
      | "retry_400_strip"
      | "last_candidate_disabled"
      | "mid_sse_stream";

    const phases: Phase[] = [
      "proactive_refresh",
      "agy_project_discovery",
      "upstream_500",
      "upstream_200",
      "retry_401_refresh",
      "retry_400_strip",
      "last_candidate_disabled",
      "mid_sse_stream",
    ];

    for (const phase of phases) {
      let hubRef!: HubServer;
      let acc1Id = "";
      let acc2Id = "";
      let step = 0;

      const hub = makeHub({
        fetch: async (req) => {
          step++;
          const url = req.url;
          const auth = req.headers.get("authorization") ?? "";

          if (phase === "proactive_refresh") {
            if (url.includes("/v1/oauth/token")) {
              hubRef.store.updateProviderAccount(acc1Id, { disabled: true });
              return Response.json({ access_token: "at_new", refresh_token: "rt_new", expires_in: 3600 });
            }
            return Response.json({ id: "ok", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 5 } });
          }

          if (phase === "agy_project_discovery") {
            if (url.includes("loadCodeAssist")) {
              hubRef.store.deleteProviderAccount(acc1Id);
              return Response.json({ cloudaicompanionProject: "proj_disc" });
            }
            return Response.json({
              response: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 5 } },
            });
          }

          if (phase === "upstream_500") {
            if (auth === "Bearer at_1") {
              hubRef.store.deleteProviderAccount(acc1Id);
              return new Response("boom", { status: 500 });
            }
            return Response.json({ id: "ok", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 5 } });
          }

          if (phase === "upstream_200") {
            hubRef.store.deleteProviderAccount(acc1Id);
            return Response.json({ id: "ok", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 5 } });
          }

          if (phase === "retry_401_refresh") {
            if (auth === "Bearer at_1" && step === 1) return new Response("unauth", { status: 401 });
            if (url.includes("/v1/oauth/token")) {
              hubRef.store.deleteProviderAccount(acc1Id);
              return Response.json({ access_token: "at_new", refresh_token: "rt_new", expires_in: 3600 });
            }
            return Response.json({ id: "ok", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 5 } });
          }

          if (phase === "retry_400_strip") {
            if (auth === "Bearer at_1") {
              hubRef.store.updateProviderAccount(acc1Id, { disabled: true });
              return Response.json(
                { type: "error", error: { type: "invalid_request_error", message: "Invalid `signature` in `thinking` block" } },
                { status: 400 },
              );
            }
            return Response.json({ id: "ok", model: "claude-sonnet-4-6", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 5 } });
          }

          if (phase === "last_candidate_disabled") {
            hubRef.store.deleteProviderAccount(acc2Id);
            return new Response("boom", { status: 502 });
          }

          // mid_sse_stream
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const enc = new TextEncoder();
              controller.enqueue(enc.encode('data: {"type":"message_start","message":{"usage":{"input_tokens":5}}}\n\n'));
              hubRef.store.deleteProviderAccount(acc1Id);
              controller.enqueue(enc.encode('data: {"type":"message_delta","usage":{"output_tokens":3}}\n\n'));
              controller.close();
            },
          });
          return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
        },
      });
      hubRef = hub;

      const isAgy = phase === "agy_project_discovery";
      const prov = hub.store.ensurePooledProvider(isAgy ? "antigravity" : "claude").provider;
      const nowIso = new Date().toISOString();
      const a1 = hub.store.createProviderAccount({
        providerId: prov.id,
        kind: "subscription",
        label: "A1",
        email: "a1@example.com",
        projectId: isAgy ? null : undefined,
        accessToken: "at_1",
        refreshToken: "rt_1",
        expiresAt: phase === "proactive_refresh" ? "2020-01-01T00:00:00.000Z" : "2028-01-01T00:00:00.000Z",
        quota: { fetchedAt: nowIso, source: "poll", windows: [{ name: isAgy ? "gemini-2.5-pro" : "5h", remainingPercent: 95 }] },
        quotaUpdatedAt: nowIso,
      });
      const a2 = hub.store.createProviderAccount({
        providerId: prov.id,
        kind: "subscription",
        label: "A2",
        email: "a2@example.com",
        projectId: isAgy ? "proj_2" : undefined,
        accessToken: "at_2",
        refreshToken: "rt_2",
        expiresAt: "2028-01-01T00:00:00.000Z",
        quota: { fetchedAt: nowIso, source: "poll", windows: [{ name: isAgy ? "gemini-2.5-pro" : "5h", remainingPercent: 60 }] },
        quotaUpdatedAt: nowIso,
      });
      acc1Id = a1.id;
      acc2Id = a2.id;

      const user = await createUser(hub, `race-${phase}@example.com`);
      const res = isAgy
        ? await call(hub, "POST", "/p/antigravity/v1beta/models/gemini-2.5-pro:generateContent", {
            key: user.key,
            headers: { "x-helm-chat": `thr_${phase}` },
            body: { contents: [{ role: "user", parts: [{ text: "hi" }] }] },
          })
        : await call(hub, "POST", "/p/claude/v1/messages", {
            key: user.key,
            headers: { "x-helm-chat": `thr_${phase}` },
            body: {
              model: "claude-sonnet-4-6",
              stream: phase === "mid_sse_stream",
              messages:
                phase === "retry_400_strip"
                  ? [
                      { role: "assistant", content: [{ type: "thinking", thinking: "t", signature: "bad" }, { type: "text", text: "a" }] },
                      { role: "user", content: "next" },
                    ]
                  : [{ role: "user", content: "hi" }],
            },
          });

      if (phase === "last_candidate_disabled") {
        expect([phase, res.status]).toEqual([phase, 502]);
        expect(res.json?.error?.message).toBeTruthy();
      } else {
        expect([phase, res.status]).toEqual([phase, 200]);
      }

      const usageCount = (
        hub.store.raw.query("SELECT COUNT(*) AS n FROM hub_usage_logs WHERE user_id = ?").get(user.userId) as { n: number }
      ).n;
      expect([phase, usageCount]).toEqual([phase, 1]);
    }
  });

  test("F10: Claude remembers chat affinity per model group so a haiku side call never moves sonnet off its warm account", async () => {
    const seen: Array<{ model: string; auth: string }> = [];
    const hub = makeHub({
      fetch: async (req) => {
        const body = (await req.json()) as { model: string };
        const auth = req.headers.get("authorization") ?? "";
        if (body.model.includes("haiku") && auth === "Bearer at_1") {
          return new Response(JSON.stringify({ error: { type: "rate_limit_error" } }), {
            status: 429,
            headers: {
              "content-type": "application/json",
              "retry-after": "300",
              "anthropic-ratelimit-unified-5h-utilization": "0.1",
              "anthropic-ratelimit-unified-5h-status": "allowed",
              "anthropic-ratelimit-unified-7d_haiku-utilization": "1.0",
              "anthropic-ratelimit-unified-7d_haiku-status": "rejected",
            },
          });
        }
        seen.push({ model: body.model, auth });
        return Response.json({ id: "m1", model: body.model, content: [{ type: "text", text: "ok" }], usage: { input_tokens: 5, output_tokens: 5 } });
      },
    });
    const claude = hub.store.ensurePooledProvider("claude").provider;
    const nowIso = new Date().toISOString();
    hub.store.createProviderAccount({
      providerId: claude.id,
      kind: "subscription",
      label: "A1",
      email: "a1@example.com",
      accessToken: "at_1",
      expiresAt: "2028-01-01T00:00:00.000Z",
      quota: { fetchedAt: nowIso, source: "poll", windows: [{ name: "5h", remainingPercent: 90 }] },
      quotaUpdatedAt: nowIso,
    });
    hub.store.createProviderAccount({
      providerId: claude.id,
      kind: "subscription",
      label: "A2",
      email: "a2@example.com",
      accessToken: "at_2",
      expiresAt: "2028-01-01T00:00:00.000Z",
      quota: { fetchedAt: nowIso, source: "poll", windows: [{ name: "5h", remainingPercent: 50 }] },
      quotaUpdatedAt: nowIso,
    });
    const user = await createUser(hub, "cl@example.com");

    await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_cl_groups" },
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "turn 1" }] },
    });
    await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_cl_groups" },
      body: { model: "claude-haiku-4-5", messages: [{ role: "user", content: "title" }] },
    });
    await call(hub, "POST", "/p/claude/v1/messages", {
      key: user.key,
      headers: { "x-helm-chat": "thr_cl_groups" },
      body: { model: "claude-sonnet-4-6", messages: [{ role: "user", content: "turn 2" }] },
    });

    expect(seen).toEqual([
      { model: "claude-sonnet-4-6", auth: "Bearer at_1" },
      { model: "claude-haiku-4-5", auth: "Bearer at_2" },
      { model: "claude-sonnet-4-6", auth: "Bearer at_1" },
    ]);
  });
});
