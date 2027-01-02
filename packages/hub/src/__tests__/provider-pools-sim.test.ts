import { describe, expect, test } from "bun:test";
import type { HubProviderType, ProviderQuotaSnapshot } from "@helm/protocol";
import { HubStore } from "../db";
import {
  choosePoolAccounts,
  extractChatKey,
  modelGroupFor,
  parseRestDecision,
  PoolRuntimeTracker,
  quotaShowsRoomForGroup,
} from "../providers/pool";

/** Deterministic mulberry32 PRNG for reproducible 200-seed pool simulations. */
function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface FakeVendorAccount {
  id: string;
  capacity5h: number;
  used5h: number;
  reset5hMs: number;
  capacity7d: number;
  used7d: number;
  reset7dMs: number;
  /** Antigravity second model group ("gemini") separate from "claude". */
  geminiCap: number;
  geminiUsed: number;
  geminiResetMs: number;
}

interface SimMetrics {
  seed: number;
  providerType: HubProviderType;
  totalRequests: number;
  falseRefusals: number;
  unreasonedMoves: number;
  followUps: number;
  cacheHits: number;
  maxUnsaturatedSpreadPct: number;
  restarts: number;
  limitsHit: number;
}

const FIVE_HOURS_MS = 5 * 3_600_000;
const SEVEN_DAYS_MS = 7 * 86_400_000;

function runSeed(seed: number): SimMetrics {
  const rng = makeRng(seed * 2654435761 + 17);
  const types: HubProviderType[] = ["claude", "codex", "antigravity"];
  const providerType = types[seed % types.length]!;
  const store = new HubStore(":memory:");

  try {
    const user = store.createUser({
      email: `sim-${seed}@example.com`,
      name: `Sim ${seed}`,
      role: "person",
      allowedProviders: [],
      monthlyTokenLimit: null,
    });
    const provider = store.ensurePooledProvider(providerType as "claude" | "codex" | "antigravity").provider;

    let nowMs = Date.parse("2026-06-01T08:00:00.000Z");

    // 3 accounts with distinctly different sizes (~1x, ~1.8x, ~2.8x — e.g. Plus / Pro / Max).
    // Sized so 60 chats (~390 turns) run unsaturated first, then the stress wave hits limits + resets + restarts.
    const baseSmall = 160 + Math.floor(rng() * 40); // 160..199
    const baseMed = Math.round(baseSmall * (1.7 + rng() * 0.3));
    const baseLarge = Math.round(baseSmall * (2.5 + rng() * 0.5));
    const caps = [baseSmall, baseMed, baseLarge];

    const vendorAccounts: FakeVendorAccount[] = [];
    const vendorById = new Map<string, FakeVendorAccount>();

    const buildQuota = (v: FakeVendorAccount, atMs: number): ProviderQuotaSnapshot => {
      const rem5h = Math.max(0, Math.min(100, ((v.capacity5h - v.used5h) / v.capacity5h) * 100));
      const rem7d = Math.max(0, Math.min(100, ((v.capacity7d - v.used7d) / v.capacity7d) * 100));
      if (providerType === "antigravity") {
        const remGem = Math.max(0, Math.min(100, ((v.geminiCap - v.geminiUsed) / v.geminiCap) * 100));
        return {
          fetchedAt: new Date(atMs).toISOString(),
          source: "poll",
          windows: [
            {
              name: "claude-sonnet-4-6",
              usedPercent: Math.round((100 - rem5h) * 100) / 100,
              remainingPercent: Math.round(rem5h * 100) / 100,
              resetAt: new Date(v.reset5hMs).toISOString(),
              status: rem5h <= 0 ? "rejected" : "allowed",
            },
            {
              name: "gemini-3-pro",
              usedPercent: Math.round((100 - remGem) * 100) / 100,
              remainingPercent: Math.round(remGem * 100) / 100,
              resetAt: new Date(v.geminiResetMs).toISOString(),
              status: remGem <= 0 ? "rejected" : "allowed",
            },
          ],
        };
      }
      const primaryName = providerType === "claude" ? "5h" : "primary";
      const secondaryName = providerType === "claude" ? "7d" : "secondary";
      return {
        fetchedAt: new Date(atMs).toISOString(),
        source: "headers",
        windows: [
          {
            name: primaryName,
            usedPercent: Math.round((100 - rem5h) * 100) / 100,
            remainingPercent: Math.round(rem5h * 100) / 100,
            resetAt: new Date(v.reset5hMs).toISOString(),
            windowSeconds: 5 * 3600,
            status: rem5h <= 0 ? "rejected" : "allowed",
          },
          {
            name: secondaryName,
            usedPercent: Math.round((100 - rem7d) * 100) / 100,
            remainingPercent: Math.round(rem7d * 100) / 100,
            resetAt: new Date(v.reset7dMs).toISOString(),
            windowSeconds: 7 * 86400,
            status: rem7d <= 0 ? "rejected" : "allowed",
          },
        ],
      };
    };

    for (let i = 0; i < 3; i++) {
      const cap5h = caps[i]!;
      const cap7d = cap5h * 6;
      const acct = store.createProviderAccount({
        providerId: provider.id,
        label: `acct-${i + 1}`,
        email: `acct${i + 1}@example.com`,
        accountId: `aid_${seed}_${i}`,
        projectId: providerType === "antigravity" ? `proj_${i}` : null,
        accessToken: `at_${i}`,
        refreshToken: `rt_${i}`,
      });
      const va: FakeVendorAccount = {
        id: acct.id,
        capacity5h: cap5h,
        used5h: 0,
        reset5hMs: nowMs + FIVE_HOURS_MS + i * 15 * 60_000,
        capacity7d: cap7d,
        used7d: 0,
        reset7dMs: nowMs + SEVEN_DAYS_MS,
        geminiCap: cap5h,
        geminiUsed: 0,
        geminiResetMs: nowMs + FIVE_HOURS_MS + i * 10 * 60_000,
      };
      vendorAccounts.push(va);
      vendorById.set(acct.id, va);
      const snap = buildQuota(va, nowMs);
      store.updateProviderAccountQuota(acct.id, snap, snap.fetchedAt);
    }

    const advanceVendorWindows = (atMs: number) => {
      for (const v of vendorAccounts) {
        if (atMs >= v.reset5hMs) {
          v.used5h = 0;
          v.reset5hMs = atMs + FIVE_HOURS_MS;
        }
        if (atMs >= v.reset7dMs) {
          v.used7d = 0;
          v.reset7dMs = atMs + SEVEN_DAYS_MS;
        }
        if (atMs >= v.geminiResetMs) {
          v.geminiUsed = 0;
          v.geminiResetMs = atMs + FIVE_HOURS_MS;
        }
      }
    };

    const vendorHasRoom = (v: FakeVendorAccount, model: string, cost: number): boolean => {
      if (providerType === "antigravity" && modelGroupFor("antigravity", model) === "gemini") {
        return v.geminiUsed + cost <= v.geminiCap;
      }
      return v.used5h + cost <= v.capacity5h && v.used7d + cost <= v.capacity7d;
    };

    // Build 60 chats with 5..8 turns each, arriving steadily across the session (~4..6 active chats at a time)
    // plus a tail stress wave that pushes accounts to their 5h limits (testing failover + rests + resets).
    interface ChatState {
      id: string;
      model: string;
      turnsLeft: number;
      lastAccountId?: string;
    }

    const chats: ChatState[] = [];
    for (let i = 0; i < 60; i++) {
      const model =
        providerType === "claude"
          ? "claude-sonnet-4-6"
          : providerType === "codex"
            ? "gpt-5.3-codex"
            : i % 4 === 0
              ? "gemini-3-pro"
              : "claude-sonnet-4-6";
      chats.push({
        id: `thr_${seed}_${i}`,
        model,
        turnsLeft: 5 + Math.floor(rng() * 4),
      });
    }

    const events: { chatIdx: number; deltaMs: number; cost: number }[] = [];
    const activeIndices: number[] = [];
    let nextNewChat = 0;

    while (nextNewChat < chats.length || activeIndices.length > 0) {
      if (nextNewChat < chats.length && (activeIndices.length < 4 || (activeIndices.length < 7 && rng() < 0.2))) {
        const burst = rng() < 0.15 ? Math.min(2, chats.length - nextNewChat) : 1;
        for (let b = 0; b < burst; b++) {
          const idx = nextNewChat++;
          chats[idx]!.turnsLeft--;
          events.push({ chatIdx: idx, deltaMs: b === 0 ? 10_000 + Math.floor(rng() * 20_000) : 0, cost: 1 });
          if (chats[idx]!.turnsLeft > 0) activeIndices.push(idx);
        }
        continue;
      }
      const pickPos = Math.floor(rng() * activeIndices.length);
      const idx = activeIndices[pickPos]!;
      chats[idx]!.turnsLeft--;
      events.push({ chatIdx: idx, deltaMs: 10_000 + Math.floor(rng() * 20_000), cost: 1 });
      if (chats[idx]!.turnsLeft <= 0) activeIndices.splice(pickPos, 1);
    }

    // Add a heavy post-wave stress burst on existing chats to force 5h limit hits and failover after unsaturated balance is measured.
    const unsaturatedEndStep = events.length;
    for (let k = 0; k < 420; k++) {
      const idx = k % chats.length;
      events.push({ chatIdx: idx, deltaMs: 5_000, cost: 3 });
    }

    let tracker = new PoolRuntimeTracker();
    let restarts = 0;
    let limitsHit = 0;
    let falseRefusals = 0;
    let unreasonedMoves = 0;
    let followUps = 0;
    let cacheHits = 0;
    let maxUnsaturatedSpreadPct = 0;
    let unsaturatedRequests = 0;

    // Schedule 2 Hub restarts during the run (in-memory tracker wiped, SQLite durable state kept!).
    const restartAt = new Set([Math.floor(events.length * 0.33), Math.floor(events.length * 0.67)]);

    const initialReset5h = vendorAccounts.map((v) => v.reset5hMs);
    let anyAccountResetOrFilled = false;

    for (let step = 0; step < events.length; step++) {
      const ev = events[step]!;
      nowMs += ev.deltaMs;
      advanceVendorWindows(nowMs);
      if (vendorAccounts.some((v, i) => v.reset5hMs !== initialReset5h[i])) {
        anyAccountResetOrFilled = true;
      }

      if (restartAt.has(step)) {
        // Simulate Hub restart: lose in-memory PoolRuntimeTracker; SQLite hub_chat_accounts & hub_account_limits survive!
        tracker = new PoolRuntimeTracker();
        restarts++;
      }

      const chat = chats[ev.chatIdx]!;
      const nowDate = new Date(nowMs);
      const headers = new Headers({ "x-helm-chat": chat.id });
      const chatKey = extractChatKey(headers, null, user.id, provider.id)!;
      const affinityRow = store.getChatAccount(user.id, provider.id, chatKey.chatHash, nowDate);
      const accounts = store.listProviderAccounts(provider.id);
      const limitsByAccount = store.listProviderAccountLimits(provider.id, nowDate);

      const sel = choosePoolAccounts({
        providerType,
        accounts,
        limitsByAccount,
        access: user.accountAccess,
        firstKind: provider.config.firstKind,
        model: chat.model,
        affinityAccountId: affinityRow?.accountId,
        inUseCounts: tracker.inUseSnapshot(),
        recentAssignments: tracker.recentSnapshot(nowMs),
        turnCursor: tracker.getCursor(provider.id),
        nowMs,
      });

      // Background refresh for any stale (>15 min) accounts using the fake vendor's current quota.
      for (const staleId of sel.staleQuotaAccountIds) {
        const va = vendorById.get(staleId)!;
        const freshSnap = buildQuota(va, nowMs);
        const updated = store.updateProviderAccountQuota(staleId, freshSnap, freshSnap.fetchedAt);
        if (updated) {
          if (updated.cooldownUntil && Date.parse(updated.cooldownUntil) > nowMs && quotaShowsRoomForGroup(providerType, freshSnap, "all", nowMs)) {
            store.updateProviderAccount(updated.id, { cooldownUntil: null, lastError: null });
          }
          for (const lim of store.listAccountLimits(updated.id, nowDate)) {
            if (quotaShowsRoomForGroup(providerType, freshSnap, lim.group, nowMs)) {
              store.clearAccountLimit(updated.id, lim.group);
            }
          }
        }
      }

      const isFollowUp = chat.lastAccountId !== undefined;
      const prevAccountId = chat.lastAccountId;
      let prevAccountReason = false;
      if (prevAccountId) {
        const prevRow = accounts.find((a) => a.id === prevAccountId);
        const prevVendor = vendorById.get(prevAccountId);
        if (
          !prevRow ||
          prevRow.disabled ||
          !sel.candidates.some((c) => c.id === prevAccountId) ||
          (prevVendor && !vendorHasRoom(prevVendor, chat.model, ev.cost))
        ) {
          prevAccountReason = true;
        }
      }

      if (sel.candidates.length > 0 && (!affinityRow || sel.candidates[0]!.id !== affinityRow.accountId)) {
        tracker.recordNewAssignment(provider.id, sel.candidates[0]!.id, nowMs);
      }

      let answeredBy: string | null = null;
      for (const cand of sel.candidates) {
        const release = tracker.acquire(cand.id);
        try {
          const va = vendorById.get(cand.id)!;
          if (!vendorHasRoom(va, chat.model, ev.cost)) {
            limitsHit++;
            if (cand.id === prevAccountId) prevAccountReason = true;
            const isGem = providerType === "antigravity" && modelGroupFor("antigravity", chat.model) === "gemini";
            const resetMs = isGem ? va.geminiResetMs : va.used7d + ev.cost > va.capacity7d ? va.reset7dMs : va.reset5hMs;
            const retrySecs = Math.max(5, Math.ceil((resetMs - nowMs) / 1000));
            const rest = parseRestDecision({
              providerType,
              model: chat.model,
              headers: providerType === "antigravity" ? new Headers() : new Headers({ "retry-after": String(retrySecs) }),
              bodyText:
                providerType === "antigravity"
                  ? JSON.stringify({
                      error: {
                        code: 429,
                        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", metadata: { quotaResetDelay: `${retrySecs}s` } }],
                      },
                    })
                  : undefined,
              storedQuota: cand.quota,
              nowMs,
            });
            if (rest.scope === "group" && rest.group) {
              store.setAccountLimit(cand.id, rest.group, rest.until, "HTTP 429");
            } else {
              store.markProviderAccountError(cand.id, "HTTP 429", rest.until);
            }
            const snap = buildQuota(va, nowMs);
            store.updateProviderAccountQuota(cand.id, snap, snap.fetchedAt);
            continue;
          }

          // Vendor succeeds!
          if (providerType === "antigravity" && modelGroupFor("antigravity", chat.model) === "gemini") {
            va.geminiUsed += ev.cost;
          } else {
            va.used5h += ev.cost;
            va.used7d += ev.cost;
          }
          const snap = buildQuota(va, nowMs);
          store.updateProviderAccountQuota(cand.id, snap, snap.fetchedAt);
          store.markProviderAccountUsed(cand.id, nowDate.toISOString());
          store.setChatAccount(user.id, provider.id, chatKey.chatHash, cand.id, nowDate);
          answeredBy = cand.id;
          break;
        } finally {
          release();
        }
      }

      if (!answeredBy) {
        // Check invariant 1: NO request refused while any account actually has room!
        const anyHasRoom = vendorAccounts.some((v) => vendorHasRoom(v, chat.model, ev.cost));
        if (anyHasRoom) falseRefusals++;
      } else {
        if (isFollowUp) {
          followUps++;
          if (answeredBy === prevAccountId) {
            cacheHits++;
          } else if (!prevAccountReason) {
            unreasonedMoves++;
          }
        }
        chat.lastAccountId = answeredBy;

        // Check invariant 4: at the end of the 60-chat unsaturated session (while none is full or reset),
        // utilization across the 3 different-sized accounts stays within 15 percentage points!
        const isPrimaryModel = !(providerType === "antigravity" && modelGroupFor("antigravity", chat.model) === "gemini");
        if (isPrimaryModel) {
          unsaturatedRequests++;
          const utils = vendorAccounts.map((v) => (v.used5h / v.capacity5h) * 100);
          if (utils.some((u) => u >= 99.9)) anyAccountResetOrFilled = true;
          if (!anyAccountResetOrFilled && step === unsaturatedEndStep - 1) {
            maxUnsaturatedSpreadPct = Math.max(...utils) - Math.min(...utils);
          }
        }
      }
    }

    return {
      seed,
      providerType,
      totalRequests: events.length,
      falseRefusals,
      unreasonedMoves,
      followUps,
      cacheHits,
      maxUnsaturatedSpreadPct,
      restarts,
      limitsHit,
    };
  } finally {
    store.close();
  }
}

describe("provider pool simulation (200 seeds, made-up clock & vendors)", () => {
  test("holds all four invariants across 200 seeds with 3 differently-sized accounts, 60 chats, limits, and restarts", () => {
    const started = Date.now();
    let totalRequests = 0;
    let totalFollowUps = 0;
    let totalCacheHits = 0;
    let totalRestarts = 0;
    let totalLimitsHit = 0;
    let worstSpreadPct = 0;
    let worstCacheHitRate = 1;

    for (let seed = 1; seed <= 200; seed++) {
      const m = runSeed(seed);
      totalRequests += m.totalRequests;
      totalFollowUps += m.followUps;
      totalCacheHits += m.cacheHits;
      totalRestarts += m.restarts;
      totalLimitsHit += m.limitsHit;
      if (m.maxUnsaturatedSpreadPct > worstSpreadPct) worstSpreadPct = m.maxUnsaturatedSpreadPct;
      const hitRate = m.followUps > 0 ? m.cacheHits / m.followUps : 1;
      if (hitRate < worstCacheHitRate) worstCacheHitRate = hitRate;

      // Invariant 1: No request refused while any account has room.
      expect(m.falseRefusals).toBe(0);
      // Invariant 2: A chat changes accounts only for a reason.
      expect(m.unreasonedMoves).toBe(0);
      // Invariant 3: Prompt cache hits >= 90% of follow-ups.
      expect(hitRate).toBeGreaterThanOrEqual(0.9);
      // Invariant 4: Use of the accounts within 15 percentage points while none is full.
      expect(m.maxUnsaturatedSpreadPct).toBeLessThanOrEqual(15);
    }

    const elapsedMs = Date.now() - started;
    expect(elapsedMs).toBeLessThan(60_000);
    expect(totalRequests).toBeGreaterThan(50_000);
    expect(totalRestarts).toBe(400);
    expect(totalLimitsHit).toBeGreaterThan(0);
    expect(totalCacheHits / totalFollowUps).toBeGreaterThanOrEqual(0.95);
    expect(worstSpreadPct).toBeLessThanOrEqual(15);
    expect(worstCacheHitRate).toBeGreaterThanOrEqual(0.9);
  }, 60_000);
});
