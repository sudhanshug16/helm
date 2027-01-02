import {
  HUB_CHAT_HEADER,
  normalizeHubChatHeader,
  sha256Hex,
  type HubAccountAccess,
  type HubAccountKind,
  type HubProviderAccountLimit,
  type HubProviderType,
  type ProviderQuotaSnapshot,
  type ProviderQuotaWindow,
} from "@helm/protocol";
import type { HubProviderAccount } from "../db";
import { accountKindAllowed } from "./access";
import { asFiniteNumber, isRecord, parseIsoOrEpochTimestamp } from "./types";

/** Quota snapshots older than 15 minutes are refreshed in the background. */
export const QUOTA_FRESH_MS = 15 * 60_000;
/** Default rest when a 429 carries no Retry-After, body reset, or full quota window. */
export const DEFAULT_REST_MS = 60_000;
/** Minimum rest duration for an explicit 429 retry hint. */
export const MIN_REST_MS = 5_000;
/** Upper bound on rest durations parsed from unstructured free-text error messages (1 hour). */
export const MAX_FREE_TEXT_REST_MS = 60 * 60_000;
/** Upper bound on rest durations parsed from structured headers/fields/quota windows (8 days). */
export const MAX_STRUCTURED_REST_MS = 8 * 86_400_000;
/** Rests longer than 15 minutes are rechecked in the background at most once per 15 minutes per account. */
export const REST_RECHECK_INTERVAL_MS = 15 * 60_000;
/** Recent new-chat assignments penalize room for up to 60 s until fresh quota reflects them. */
export const RECENT_ASSIGN_WINDOW_MS = 60_000;

const IN_USE_ROOM_PENALTY = 4;
const RECENT_ASSIGN_ROOM_PENALTY = 3;

export interface AccountLimitEntry {
  group: string;
  until: string;
}

/** Map a provider type + requested model name to its rate-limit / quota model group. */
export function modelGroupFor(providerType: HubProviderType, model?: string): string {
  const m = (model ?? "").trim().toLowerCase();
  if (!m) return "all";
  if (providerType === "antigravity") {
    if (m.includes("claude")) return "claude";
    if (m.includes("flash")) return "gemini-flash";
    if (m.includes("gemini")) return "gemini";
    if (m.includes("gpt") || m.includes("codex") || /^o[1-9]\b/.test(m)) return "gpt";
    const base = m.replace(/-(?:low|medium|high|xhigh|tiered)$/i, "");
    return base || "all";
  }
  if (providerType === "claude") {
    if (m.includes("opus")) return "opus";
    if (m.includes("sonnet")) return "sonnet";
    if (m.includes("haiku")) return "haiku";
    return "all";
  }
  return "all";
}

function parseFutureMs(iso: string | null | undefined, nowMs: number): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) && ms > nowMs ? ms : 0;
}

/**
 * Latest rest deadline (epoch ms) blocking `account` for `model`, or `0` if usable at `nowMs`.
 * Whole-account `cooldownUntil` blocks every model; group limits block only matching groups.
 */
export function restEndForModelMs(
  account: Pick<HubProviderAccount, "cooldownUntil">,
  limits: readonly AccountLimitEntry[] | undefined,
  providerType: HubProviderType,
  model: string | undefined,
  nowMs: number,
): number {
  let untilMs = parseFutureMs(account.cooldownUntil, nowMs);
  if (!limits || limits.length === 0) return untilMs;
  const group = modelGroupFor(providerType, model);
  const modelLower = (model ?? "").trim().toLowerCase();
  for (const lim of limits) {
    const limMs = parseFutureMs(lim.until, nowMs);
    if (limMs <= nowMs) continue;
    const g = lim.group.toLowerCase();
    if (g === "all" || g === group || (modelLower && g === modelLower)) {
      if (limMs > untilMs) untilMs = limMs;
    }
  }
  return untilMs;
}

/** True when `account` is resting (account-wide or for the asked model's group) at `nowMs`. */
export function isRestingForModel(
  account: Pick<HubProviderAccount, "cooldownUntil">,
  limits: readonly AccountLimitEntry[] | undefined,
  providerType: HubProviderType,
  model: string | undefined,
  nowMs: number,
): boolean {
  return restEndForModelMs(account, limits, providerType, model, nowMs) > nowMs;
}

/** Latest active rest deadline (epoch ms) across whole-account cooldown and any per-model-group limit. */
export function maxActiveRestEndMs(
  account: Pick<HubProviderAccount, "cooldownUntil">,
  limits: readonly AccountLimitEntry[] | undefined,
  nowMs: number,
): number {
  let untilMs = parseFutureMs(account.cooldownUntil, nowMs);
  if (limits) {
    for (const lim of limits) {
      const limMs = parseFutureMs(lim.until, nowMs);
      if (limMs > untilMs) untilMs = limMs;
    }
  }
  return untilMs;
}

/**
 * True when a resting subscription account should be rechecked in the background with its own
 * quota numbers (rest longer than 15 minutes, at most once per 15 minutes per account).
 */
export function shouldRecheckLongRest(
  account: Pick<HubProviderAccount, "kind" | "disabled" | "cooldownUntil" | "lastError" | "quotaUpdatedAt" | "quota">,
  limits: readonly AccountLimitEntry[] | undefined,
  nowMs: number,
  lastRecheckMs?: number,
  knownLongRestUntilMs?: number,
): boolean {
  if (account.disabled || account.kind !== "subscription") return false;
  const restEndMs = maxActiveRestEndMs(account, limits, nowMs);
  if (restEndMs <= nowMs) return false;
  const isLongRest =
    restEndMs - nowMs > REST_RECHECK_INTERVAL_MS ||
    (knownLongRestUntilMs !== undefined && knownLongRestUntilMs > nowMs);
  if (!isLongRest) return false;
  if (lastRecheckMs !== undefined && Number.isFinite(lastRecheckMs)) {
    return nowMs - lastRecheckMs >= REST_RECHECK_INTERVAL_MS;
  }
  const updatedIso = account.quotaUpdatedAt ?? account.quota?.fetchedAt;
  const updatedMs = updatedIso ? Date.parse(updatedIso) : Number.NaN;
  if (Number.isFinite(updatedMs) && nowMs - updatedMs < REST_RECHECK_INTERVAL_MS) {
    return false;
  }
  return true;
}

/**
 * True when a 429 / limit message depends on the caller's request itself (prompt/context too long,
 * unknown/invalid/unsupported model) rather than the account's quota. Such errors must NEVER rest
 * a shared account or fail over to another account.
 */
export function isRequestDependentLimitError(bodyText?: string): boolean {
  if (!bodyText || !bodyText.trim()) return false;
  // Never run regexes over unlimited text: inspect at most the first 64 KB.
  const sample = bodyText.length > 65_536 ? bodyText.slice(0, 65_536) : bodyText;
  const fragments: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(sample);
  } catch {
    parsed = undefined;
  }
  const collect = (obj: Record<string, unknown>) => {
    for (const key of ["type", "code", "message", "status", "reason"]) {
      const v = obj[key];
      if (typeof v === "string" && v.trim()) fragments.push(v.trim());
    }
  };
  const collectNode = (node: unknown) => {
    if (!isRecord(node)) return;
    collect(node);
    if (isRecord(node.error)) {
      collect(node.error);
      if (Array.isArray(node.error.details)) {
        for (const d of node.error.details) {
          if (isRecord(d)) collect(d);
        }
      }
    }
  };
  if (Array.isArray(parsed)) {
    for (const item of parsed.slice(0, 8)) collectNode(item);
  } else {
    collectNode(parsed);
  }
  const combined = fragments.length > 0 ? fragments.join("\n") : sample;
  const bounded = combined.length > 65_536 ? combined.slice(0, 65_536) : combined;
  return (
    /\b(?:request_too_large|context_length_exceeded|model_not_found|invalid_model|unsupported_model|string_above_max_length)\b/i.test(bounded) ||
    /\b(?:request|prompt|input|message|payload)\s+(?:is\s+)?too\s+(?:large|long|big)\b/i.test(bounded) ||
    /\b(?:exceeds?|over)\s+(?:the\s+)?(?:max(?:imum)?\s+)?(?:context|prompt|input|request)\s+(?:length|size|limit|tokens)\b/i.test(bounded) ||
    /\b(?:maximum|max)\s+context\s+length\b/i.test(bounded) ||
    /\btoo\s+many\s+tokens\s+in\s+(?:a\s+single\s+|this\s+)?request\b/i.test(bounded) ||
    /\b(?:unknown|invalid|unsupported|unrecognized)\s+model\b/i.test(bounded) ||
    /\bmodel\b[^.\n]{0,80}\b(?:not\s+found|does\s+not\s+exist|is\s+not\s+(?:supported|valid|available))\b/i.test(bounded)
  );
}

/**
 * Earliest ISO timestamp when ANY allowed, enabled account becomes ready for `model`,
 * or `null` if at least one is ready right now (or none are enabled).
 */
export function earliestReadyAtForModel(
  accounts: readonly Pick<HubProviderAccount, "id" | "kind" | "disabled" | "cooldownUntil">[],
  limitsByAccount: ReadonlyMap<string, readonly AccountLimitEntry[]>,
  providerType: HubProviderType,
  access: HubAccountAccess,
  model: string | undefined,
  nowMs: number,
): string | null {
  const enabled = accounts.filter((a) => !a.disabled && accountKindAllowed(access, a.kind));
  if (enabled.length === 0) return null;
  let earliest = Number.POSITIVE_INFINITY;
  for (const a of enabled) {
    const end = restEndForModelMs(a, limitsByAccount.get(a.id), providerType, model, nowMs);
    if (end <= nowMs) return null;
    if (end < earliest) earliest = end;
  }
  return Number.isFinite(earliest) ? new Date(earliest).toISOString() : null;
}

/** Remaining percent (0..100) of a quota window at `nowMs`. A window whose reset time has passed counts as empty (100%). */
export function effectiveWindowRemainingPercent(window: ProviderQuotaWindow, nowMs: number): number | undefined {
  if (window.resetAt) {
    const resetMs = Date.parse(window.resetAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return 100;
  }
  if (typeof window.remainingPercent === "number" && Number.isFinite(window.remainingPercent)) {
    return Math.min(100, Math.max(0, window.remainingPercent));
  }
  if (typeof window.usedPercent === "number" && Number.isFinite(window.usedPercent)) {
    return Math.min(100, Math.max(0, 100 - window.usedPercent));
  }
  return undefined;
}

/** Select the quota windows that govern `model` on `providerType`. */
export function relevantWindowsForModel(
  providerType: HubProviderType,
  quota: ProviderQuotaSnapshot | null | undefined,
  model?: string,
): ProviderQuotaWindow[] {
  const windows = quota?.windows ?? [];
  if (windows.length === 0) return [];
  const m = (model ?? "").trim().toLowerCase();

  if (providerType === "claude") {
    const group = modelGroupFor("claude", model);
    const matched = windows.filter((w) => {
      const n = w.name.toLowerCase();
      if (n === "5h" || n === "five_hour" || n === "7d" || n === "seven_day") return true;
      if (group === "opus" && n.includes("opus")) return true;
      if (group === "sonnet" && n.includes("sonnet")) return true;
      if (group === "haiku" && n.includes("haiku")) return true;
      return false;
    });
    return matched.length > 0 ? matched : windows;
  }

  if (providerType === "codex") {
    const matched = windows.filter((w) => {
      const n = w.name.toLowerCase();
      if (n === "primary" || n === "secondary" || n === "5h" || n === "7d") return true;
      if (w.windowSeconds === 5 * 3600 || w.windowSeconds === 7 * 86400) return true;
      if (m && (n === m || m.includes(n) || n.includes(m))) return true;
      return false;
    });
    return matched.length > 0 ? matched : windows;
  }

  if (providerType === "antigravity") {
    if (m) {
      const exact = windows.filter((w) => w.name.toLowerCase() === m);
      if (exact.length > 0) return exact;
      const base = m.replace(/-(?:low|medium|high|xhigh|tiered)$/i, "");
      const byBase = windows.filter((w) => w.name.toLowerCase().replace(/-(?:low|medium|high|xhigh|tiered)$/i, "") === base);
      if (byBase.length > 0) return byBase;
      const targetGroup = modelGroupFor("antigravity", model);
      const byGroup = windows.filter((w) => modelGroupFor("antigravity", w.name) === targetGroup);
      if (byGroup.length > 0) return byGroup;
    }
    return windows;
  }

  return windows;
}

export interface AccountQuotaStatus {
  hasFreshQuota: boolean;
  needsRefresh: boolean;
  roomPercent: number | null;
  allReset: boolean;
}

/** Evaluate quota freshness and tightest remaining room (0..100) for `account` on `model` at `nowMs`. */
export function accountQuotaStatus(
  account: Pick<HubProviderAccount, "kind" | "quota" | "quotaUpdatedAt">,
  providerType: HubProviderType,
  model: string | undefined,
  nowMs: number,
): AccountQuotaStatus {
  if (account.kind !== "subscription") {
    return { hasFreshQuota: false, needsRefresh: false, roomPercent: null, allReset: false };
  }
  const quota = account.quota;
  if (!quota || quota.error || quota.windows.length === 0) {
    return { hasFreshQuota: false, needsRefresh: true, roomPercent: null, allReset: false };
  }
  const updatedIso = account.quotaUpdatedAt ?? quota.fetchedAt;
  const updatedMs = updatedIso ? Date.parse(updatedIso) : Number.NaN;
  const fresh = Number.isFinite(updatedMs) && nowMs - updatedMs <= QUOTA_FRESH_MS;

  const rel = relevantWindowsForModel(providerType, quota, model);
  const rooms: number[] = [];
  let resetCount = 0;
  for (const w of rel) {
    const r = effectiveWindowRemainingPercent(w, nowMs);
    if (r !== undefined) {
      rooms.push(r);
      if (w.resetAt) {
        const rms = Date.parse(w.resetAt);
        if (Number.isFinite(rms) && rms <= nowMs) resetCount++;
      }
    }
  }
  if (rooms.length === 0) {
    return { hasFreshQuota: false, needsRefresh: true, roomPercent: null, allReset: false };
  }
  const tightest = Math.min(...rooms);
  const allReset = resetCount === rooms.length && rooms.length > 0;
  return {
    hasFreshQuota: fresh,
    needsRefresh: !fresh,
    roomPercent: fresh ? tightest : allReset ? 100 : null,
    allReset,
  };
}

/**
 * True when a non-error quota snapshot shows room (> 0% remaining and not rejected)
 * for all windows governing `group` (or `"all"` for whole-account rests).
 */
export function quotaShowsRoomForGroup(
  providerType: HubProviderType,
  quota: ProviderQuotaSnapshot | null | undefined,
  group: string,
  nowMs: number,
): boolean {
  if (!quota || quota.error || quota.windows.length === 0) return false;
  let windows: ProviderQuotaWindow[];
  if (group === "all") {
    windows =
      providerType === "claude"
        ? quota.windows.filter((w) => {
            const n = w.name.toLowerCase();
            return n === "5h" || n === "five_hour" || n === "7d" || n === "seven_day";
          })
        : providerType === "codex"
          ? quota.windows.filter((w) => {
              const n = w.name.toLowerCase();
              return n === "primary" || n === "secondary" || w.windowSeconds === 5 * 3600 || w.windowSeconds === 7 * 86400;
            })
          : quota.windows;
    if (windows.length === 0) windows = quota.windows;
  } else {
    windows = quota.windows.filter((w) => {
      const n = w.name.toLowerCase();
      if (providerType === "antigravity") return modelGroupFor("antigravity", n) === group || n === group;
      if (providerType === "claude") return n.includes(group);
      return n === group || n.includes(group);
    });
  }
  if (windows.length === 0) return false;
  let sawNumeric = false;
  for (const w of windows) {
    const rem = effectiveWindowRemainingPercent(w, nowMs);
    if (rem === undefined) continue;
    sawNumeric = true;
    const expired = w.resetAt ? Date.parse(w.resetAt) <= nowMs : false;
    if (rem <= 0 || (!expired && w.status === "rejected")) return false;
  }
  return sawNumeric;
}

export interface ChoosePoolInput {
  providerType: HubProviderType;
  accounts: readonly HubProviderAccount[];
  limitsByAccount?: ReadonlyMap<string, readonly AccountLimitEntry[]>;
  access?: HubAccountAccess;
  firstKind?: HubAccountKind;
  model?: string;
  affinityAccountId?: string;
  inUseCounts?: ReadonlyMap<string, number>;
  recentAssignments?: ReadonlyMap<string, readonly number[]>;
  turnCursor?: number;
  nowMs: number;
}

export interface ChoosePoolResult {
  candidates: HubProviderAccount[];
  staleQuotaAccountIds: string[];
  earliestReadyAt: string | null;
}

/**
 * Pure pool selection & ordering.
 *
 * Order:
 * 1. Allowed kind for the user (`access`), not disabled, not resting for the asked model.
 * 2. `firstKind` before the other kind.
 * 3. Account that answered this chat last (`affinityAccountId`).
 * 4. Balance: most room in the windows that matter for the asked model, subtracting in-flight
 *    requests and recent new-chat assignments since the last quota update; stale/missing quota
 *    triggers background refresh and falls back to least-recently-used; equal room rotates in turn.
 */
export function choosePoolAccounts(input: ChoosePoolInput): ChoosePoolResult {
  const {
    providerType,
    accounts,
    limitsByAccount = new Map<string, readonly AccountLimitEntry[]>(),
    access = "any",
    firstKind = "subscription",
    model,
    affinityAccountId,
    inUseCounts,
    recentAssignments,
    turnCursor = 0,
    nowMs,
  } = input;

  const eligible: HubProviderAccount[] = [];
  const staleQuotaAccountIds: string[] = [];

  for (const a of accounts) {
    if (a.disabled || !accountKindAllowed(access, a.kind)) continue;
    if (isRestingForModel(a, limitsByAccount.get(a.id), providerType, model, nowMs)) continue;
    eligible.push(a);
  }

  if (eligible.length === 0) {
    return {
      candidates: [],
      staleQuotaAccountIds: [],
      earliestReadyAt: earliestReadyAtForModel(accounts, limitsByAccount, providerType, access, model, nowMs),
    };
  }

  const statuses = new Map<string, AccountQuotaStatus>();
  const eligibleSubCount = eligible.filter((a) => a.kind === "subscription").length;
  for (const a of eligible) {
    const st = accountQuotaStatus(a, providerType, model, nowMs);
    statuses.set(a.id, st);
    if (st.needsRefresh && eligibleSubCount >= 2) staleQuotaAccountIds.push(a.id);
  }

  const recentCountFor = (a: HubProviderAccount): number => {
    const times = recentAssignments?.get(a.id);
    if (!times || times.length === 0) return 0;
    const quotaMs = a.quotaUpdatedAt ? Date.parse(a.quotaUpdatedAt) : a.quota?.fetchedAt ? Date.parse(a.quota.fetchedAt) : Number.NaN;
    let count = 0;
    for (const t of times) {
      if (nowMs - t > RECENT_ASSIGN_WINDOW_MS) continue;
      if (Number.isFinite(quotaMs) && t <= quotaMs) continue;
      count++;
    }
    return count;
  };

  const sortTier = (tier: HubProviderAccount[]): HubProviderAccount[] => {
    if (tier.length <= 1) return [...tier];

    const affinityIdx = affinityAccountId ? tier.findIndex((a) => a.id === affinityAccountId) : -1;
    const affinity = affinityIdx >= 0 ? tier[affinityIdx]! : null;
    const rest = affinity ? tier.filter((a) => a.id !== affinity.id) : [...tier];
    if (rest.length <= 1) return affinity ? [affinity, ...rest] : rest;

    const anyRoomKnown = rest.some((a) => statuses.get(a.id)?.roomPercent !== null);
    const n = rest.length;
    const cursor = ((turnCursor % n) + n) % n;
    const indexById = new Map<string, number>();
    rest.forEach((a, i) => indexById.set(a.id, i));

    const turnRank = (id: string): number => {
      const idx = indexById.get(id) ?? 0;
      return (idx - cursor + n) % n;
    };

    const meta = new Map<
      string,
      { effectiveRoom: number; load: number; lastUsedMs: number; turn: number }
    >();
    for (const a of rest) {
      const inUse = inUseCounts?.get(a.id) ?? 0;
      const recent = recentCountFor(a);
      const load = inUse + recent;
      const st = statuses.get(a.id)!;
      const baseRoom = st.roomPercent !== null ? st.roomPercent : 50;
      const effectiveRoom = Math.round((baseRoom - inUse * IN_USE_ROOM_PENALTY - recent * RECENT_ASSIGN_ROOM_PENALTY) * 100) / 100;
      const lastUsedMs = a.lastUsedAt ? Date.parse(a.lastUsedAt) : Number.NEGATIVE_INFINITY;
      meta.set(a.id, {
        effectiveRoom,
        load,
        lastUsedMs: Number.isNaN(lastUsedMs) ? Number.NEGATIVE_INFINITY : lastUsedMs,
        turn: turnRank(a.id),
      });
    }

    rest.sort((a, b) => {
      const ma = meta.get(a.id)!;
      const mb = meta.get(b.id)!;
      if (anyRoomKnown) {
        if (ma.effectiveRoom !== mb.effectiveRoom) return mb.effectiveRoom - ma.effectiveRoom;
        if (ma.load !== mb.load) return ma.load - mb.load;
        if (ma.lastUsedMs !== mb.lastUsedMs) return ma.lastUsedMs - mb.lastUsedMs;
        return ma.turn - mb.turn;
      }
      // No fresh quota numbers: spread concurrent load, then least recently used, then in turn.
      if (ma.load !== mb.load) return ma.load - mb.load;
      if (ma.lastUsedMs !== mb.lastUsedMs) return ma.lastUsedMs - mb.lastUsedMs;
      return ma.turn - mb.turn;
    });

    return affinity ? [affinity, ...rest] : rest;
  };

  const primaryTier = eligible.filter((a) => a.kind === firstKind);
  const secondaryTier = eligible.filter((a) => a.kind !== firstKind);
  const candidates = [...sortTier(primaryTier), ...sortTier(secondaryTier)];

  return { candidates, staleQuotaAccountIds, earliestReadyAt: null };
}

// ---------------------------------------------------------------------------
// Chat key extraction (SHA-256 per user + provider)
// ---------------------------------------------------------------------------

function extractTextContent(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === "string") {
        if (item.trim()) parts.push(item.trim());
      } else if (isRecord(item)) {
        if (typeof item.text === "string" && item.text.trim()) parts.push(item.text.trim());
        else if (typeof item.content === "string" && item.content.trim()) parts.push(item.content.trim());
      }
    }
    return parts.join("\n").trim();
  }
  if (isRecord(value)) {
    if (Array.isArray(value.parts)) return extractTextContent(value.parts);
    if (typeof value.text === "string") return value.text.trim();
    if (value.content !== undefined) return extractTextContent(value.content);
  }
  return "";
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string") {
      const s = v.trim();
      if (s) return s.slice(0, 200);
    }
  }
  return undefined;
}

function extractBodyChatIdentifier(body: Record<string, unknown>): string | undefined {
  const convObj = isRecord(body.conversation) ? body.conversation : undefined;
  const metaObj = isRecord(body.metadata) ? body.metadata : undefined;
  const reqObj = isRecord(body.request) ? body.request : undefined;
  return firstNonEmptyString(
    body.prompt_cache_key,
    body.conversation_id,
    body.conversationId,
    body.session_id,
    body.sessionId,
    typeof body.conversation === "string" ? body.conversation : undefined,
    convObj?.id,
    metaObj?.session_id,
    metaObj?.conversation_id,
    reqObj?.prompt_cache_key,
    reqObj?.session_id,
    reqObj?.conversation_id,
  );
}

function extractFirstMessageAndSystem(body: Record<string, unknown>): string | undefined {
  const root = isRecord(body.request) ? body.request : body;

  // System text across Anthropic, OpenAI Responses/Chat, and Gemini.
  const systemParts: string[] = [];
  for (const sysField of [root.system, root.instructions, root.systemInstruction, root.system_instruction]) {
    const t = extractTextContent(sysField);
    if (t) systemParts.push(t);
  }

  let firstUser = "";

  // Anthropic & OpenAI Chat: `messages[]`
  if (Array.isArray(root.messages)) {
    for (const msg of root.messages) {
      if (!isRecord(msg)) continue;
      if (msg.role === "system" || msg.role === "developer") {
        const t = extractTextContent(msg.content);
        if (t) systemParts.push(t);
      } else if (!firstUser && msg.role === "user") {
        firstUser = extractTextContent(msg.content);
      }
    }
  }

  // OpenAI Responses: `input` (string or array)
  if (!firstUser && typeof root.input === "string") {
    firstUser = root.input.trim();
  } else if (Array.isArray(root.input)) {
    for (const item of root.input) {
      if (!isRecord(item)) continue;
      if (item.role === "system" || item.role === "developer") {
        const t = extractTextContent(item.content);
        if (t) systemParts.push(t);
      } else if (!firstUser && item.role === "user") {
        firstUser = extractTextContent(item.content);
      }
    }
  }

  // Gemini / Antigravity: `contents[]`
  if (!firstUser && Array.isArray(root.contents)) {
    for (const c of root.contents) {
      if (!isRecord(c)) continue;
      const role = typeof c.role === "string" ? c.role.toLowerCase() : "user";
      if (role === "user") {
        const t = extractTextContent(c.parts);
        if (t) {
          firstUser = t;
          break;
        }
      }
    }
  }

  if (!firstUser) return undefined;
  return `${systemParts.join("\n")}\0${firstUser}`;
}

export interface ExtractedChatKey {
  chatHash: string;
  source: "helm" | "header" | "body" | "message";
}

/**
 * Derive a stable, per-(user, provider, modelGroup) SHA-256 chat key in priority order:
 * 1. `x-helm-chat` header (validated printable ASCII <= 200 chars)
 * 2. Claude Code / Codex session headers (`x-claude-code-session-id`, `session-id`, `session_id`, `conversation_id`)
 * 3. Body conversation / session / `prompt_cache_key` field
 * 4. Hash of the first user message + system text
 *
 * Scoped per model group (when `modelGroup !== "all"`) so auxiliary side calls (e.g. flash-lite or
 * haiku title generation) never evict the main model's warm-cached account.
 */
export function extractChatKey(
  headers: Headers,
  bodyBytes: Uint8Array | null,
  userId: string,
  providerId: string,
  modelGroup = "all",
): ExtractedChatKey | undefined {
  const groupPrefix = modelGroup && modelGroup !== "all" ? `${modelGroup}\0` : "";
  const hash = (tag: ExtractedChatKey["source"], raw: string): ExtractedChatKey => ({
    chatHash: sha256Hex(`${userId}\0${providerId}\0${groupPrefix}${tag}\0${raw}`),
    source: tag,
  });

  const helmChat = normalizeHubChatHeader(headers.get(HUB_CHAT_HEADER));
  if (helmChat) return hash("helm", helmChat);

  const sessionHdr = firstNonEmptyString(
    headers.get("x-claude-code-session-id"),
    headers.get("session-id"),
    headers.get("session_id"),
    headers.get("conversation_id"),
    headers.get("x-session-id"),
  );
  if (sessionHdr) return hash("header", sessionHdr);

  if (bodyBytes && bodyBytes.byteLength > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bodyBytes));
    } catch {
      parsed = undefined;
    }
    if (isRecord(parsed)) {
      const bodyId = extractBodyChatIdentifier(parsed);
      if (bodyId) return hash("body", bodyId);
      const firstMsg = extractFirstMessageAndSystem(parsed);
      if (firstMsg) return hash("message", firstMsg);
    }
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Rest duration & scope parsing (no 1-hour cap when vendor specifies later)
// ---------------------------------------------------------------------------

/** Parse protobuf / Google / human duration strings like `"42s"`, `"123.5s"`, `"2h15m30s"`, `"500ms"`. */
export function parseDurationMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return Math.ceil(raw * 1000);
  }
  if (isRecord(raw)) {
    const secs = asFiniteNumber(raw.seconds) ?? 0;
    const nanos = asFiniteNumber(raw.nanos) ?? 0;
    const ms = Math.ceil(secs * 1000 + nanos / 1_000_000);
    return ms > 0 ? ms : undefined;
  }
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? Math.ceil(n * 1000) : undefined;
  }
  let totalMs = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(ms|hrs|hr|mins|min|secs|sec|d|h|m|s)(?![a-z])/gi;
  for (const m of s.matchAll(re)) {
    const val = Number(m[1]);
    const unit = m[2]!.toLowerCase();
    if (!Number.isFinite(val)) continue;
    matched = true;
    if (unit === "d") totalMs += val * 86_400_000;
    else if (unit === "h" || unit === "hr" || unit === "hrs") totalMs += val * 3_600_000;
    else if (unit === "m" || unit === "min" || unit === "mins") totalMs += val * 60_000;
    else if (unit === "s" || unit === "sec" || unit === "secs") totalMs += val * 1000;
    else if (unit === "ms") totalMs += val;
  }
  return matched && totalMs > 0 ? Math.ceil(totalMs) : undefined;
}

function clampRestUntilMs(targetMs: number, nowMs: number, maxMs: number = MAX_STRUCTURED_REST_MS): number | undefined {
  if (!Number.isFinite(targetMs) || targetMs <= nowMs) return undefined;
  const delta = Math.max(MIN_REST_MS, Math.min(maxMs, targetMs - nowMs));
  return nowMs + delta;
}

function parseRetryAfterMs(headers: Headers, nowMs: number): number | undefined {
  const raw = headers.get("retry-after")?.trim();
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const secs = Number(raw);
    if (Number.isFinite(secs) && secs > 0) return clampRestUntilMs(nowMs + Math.ceil(secs * 1000), nowMs, MAX_STRUCTURED_REST_MS);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs) && dateMs > nowMs) return clampRestUntilMs(dateMs, nowMs, MAX_STRUCTURED_REST_MS);
  return undefined;
}

function parseStructuredBodyRestMs(bodyText: string | undefined, nowMs: number): number | undefined {
  if (!bodyText || !bodyText.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }

  const checkObj = (o: Record<string, unknown>): number | undefined => {
    // 1. Explicit timestamps (`resets_at`, `reset_at`, `quotaResetTimeStamp`)
    for (const key of ["resets_at", "reset_at", "resetAt", "quotaResetTimeStamp", "quota_reset_timestamp"]) {
      const iso = parseIsoOrEpochTimestamp(o[key]);
      if (iso) {
        const ms = clampRestUntilMs(Date.parse(iso), nowMs, MAX_STRUCTURED_REST_MS);
        if (ms) return ms;
      }
    }
    // 2. Explicit second/duration fields (`resets_in_seconds`, `retry_after`, `retryDelay`, `quotaResetDelay`)
    for (const key of ["resets_in_seconds", "reset_after_seconds", "retry_after_seconds", "retry_after", "retryDelay", "quotaResetDelay"]) {
      const dur = parseDurationMs(o[key]);
      if (dur) {
        const ms = clampRestUntilMs(nowMs + dur, nowMs, MAX_STRUCTURED_REST_MS);
        if (ms) return ms;
      }
    }
    return undefined;
  };

  if (isRecord(parsed)) {
    const top = checkObj(parsed);
    if (top) return top;

    const errObj = isRecord(parsed.error) ? parsed.error : undefined;
    if (errObj) {
      const direct = checkObj(errObj);
      if (direct) return direct;

      // Google RPC error.details[] (RetryInfo / ErrorInfo metadata.quotaResetDelay / quotaResetTimeStamp)
      if (Array.isArray(errObj.details)) {
        let bestMs: number | undefined;
        for (const d of errObj.details) {
          if (!isRecord(d)) continue;
          const dMs = checkObj(d) ?? (isRecord(d.metadata) ? checkObj(d.metadata) : undefined);
          if (dMs && (!bestMs || dMs > bestMs)) bestMs = dMs;
        }
        if (bestMs) return bestMs;
      }
    }
  }
  return undefined;
}

function parseFreeTextBodyRestMs(bodyText: string | undefined, nowMs: number): number | undefined {
  if (!bodyText || !bodyText.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bodyText);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const errObj = isRecord(parsed.error) ? parsed.error : undefined;
  const message =
    typeof errObj?.message === "string"
      ? errObj.message
      : typeof parsed.message === "string"
        ? parsed.message
        : undefined;
  if (!message) return undefined;
  const m = /(?:reset|try again|retry)\s+(?:after|in)\s+([0-9.\s dhms]+)/i.exec(message);
  if (!m) return undefined;
  const dur = parseDurationMs(m[1]);
  return dur ? clampRestUntilMs(nowMs + dur, nowMs, MAX_FREE_TEXT_REST_MS) : undefined;
}

function parseFullQuotaWindowRestMs(
  providerType: HubProviderType,
  model: string | undefined,
  quota: ProviderQuotaSnapshot | null | undefined,
  nowMs: number,
): number | undefined {
  if (!quota || quota.windows.length === 0) return undefined;
  const rel = relevantWindowsForModel(providerType, quota, model);
  let latestMs: number | undefined;
  for (const w of rel) {
    const rem = effectiveWindowRemainingPercent(w, nowMs);
    const isFull = w.status === "rejected" || (rem !== undefined && rem <= 0);
    if (!isFull || !w.resetAt) continue;
    const ms = clampRestUntilMs(Date.parse(w.resetAt), nowMs, MAX_STRUCTURED_REST_MS);
    if (ms && (!latestMs || ms > latestMs)) latestMs = ms;
  }
  return latestMs;
}

export interface RestDecision {
  scope: "account" | "group";
  group?: string;
  until: string;
  source?: "structured" | "free_text" | "default";
}

/**
 * Determine rest scope (per-model-group vs whole-account) and exact end timestamp on a 429.
 * Priority:
 * 1. Structured Retry-After header (<= 8 days)
 * 2. Structured vendor body fields (`resets_at`, `resets_in_seconds`, Google `RetryInfo`/`quotaResetDelay`) (<= 8 days)
 * 3. Full quota window from passive headers or stored quota snapshot (<= 8 days)
 * 4. Free-text fallback in `error.message` (<= 1 hour)
 * 5. 60 s default fallback
 */
export function parseRestDecision(params: {
  providerType: HubProviderType;
  model?: string;
  headers: Headers;
  bodyText?: string;
  passiveQuota?: ProviderQuotaSnapshot | null;
  storedQuota?: ProviderQuotaSnapshot | null;
  nowMs: number;
}): RestDecision {
  const { providerType, model, headers, bodyText, passiveQuota, storedQuota, nowMs } = params;

  const structuredMs =
    parseRetryAfterMs(headers, nowMs) ??
    parseStructuredBodyRestMs(bodyText, nowMs) ??
    parseFullQuotaWindowRestMs(providerType, model, passiveQuota, nowMs) ??
    parseFullQuotaWindowRestMs(providerType, model, storedQuota, nowMs);
  const freeTextMs = structuredMs === undefined ? parseFreeTextBodyRestMs(bodyText, nowMs) : undefined;
  const source: RestDecision["source"] =
    structuredMs !== undefined ? "structured" : freeTextMs !== undefined ? "free_text" : "default";
  const untilMs = structuredMs ?? freeTextMs ?? nowMs + DEFAULT_REST_MS;
  const until = new Date(untilMs).toISOString();

  // Decide scope: per model group vs whole account.
  if (providerType === "antigravity") {
    const accountWide = Boolean(bodyText && /ACCOUNT_DISABLED|BILLING_DISABLED|USER_SUSPENDED|ACCOUNT_SUSPENDED/i.test(bodyText));
    const group = modelGroupFor("antigravity", model);
    if (!accountWide && group !== "all") {
      return { scope: "group", group, until, source };
    }
    return { scope: "account", until, source };
  }

  if (providerType === "claude") {
    const quota = passiveQuota ?? storedQuota;
    if (quota && quota.windows.length > 0) {
      const generalFull = quota.windows.some((w) => {
        const n = w.name.toLowerCase();
        if (n !== "5h" && n !== "five_hour" && n !== "7d" && n !== "seven_day") return false;
        const rem = effectiveWindowRemainingPercent(w, nowMs);
        return w.status === "rejected" || (rem !== undefined && rem <= 0);
      });
      if (!generalFull) {
        const rejectedModelWin = quota.windows.find((w) => {
          const n = w.name.toLowerCase();
          if (n === "5h" || n === "five_hour" || n === "7d" || n === "seven_day") return false;
          const rem = effectiveWindowRemainingPercent(w, nowMs);
          return w.status === "rejected" || (rem !== undefined && rem <= 0);
        });
        if (rejectedModelWin) {
          const group = modelGroupFor("claude", rejectedModelWin.name);
          if (group !== "all") return { scope: "group", group, until, source };
        }
      }
    }
    return { scope: "account", until, source };
  }

  return { scope: "account", until, source };
}

// ---------------------------------------------------------------------------
// Live in-memory pool load tracker (inUse, recent new-chat assignments, turn cursor)
// ---------------------------------------------------------------------------

/** Max recent new-chat balance penalties one user can contribute per account within the 60s window. */
const MAX_RECENT_PER_USER_ACCOUNT = 3;

/** Per-Hub in-memory tracker for live request concurrency, recent new-chat assignments, in-flight chat reservations, and turn rotation. */
export class PoolRuntimeTracker {
  private readonly inUse = new Map<string, number>();
  private readonly recent = new Map<string, { at: number; userId?: string }[]>();
  private readonly cursors = new Map<string, number>();
  private readonly chatReservations = new Map<string, { accountId: string; count: number }>();

  acquire(accountId: string): () => void {
    this.inUse.set(accountId, (this.inUse.get(accountId) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = (this.inUse.get(accountId) ?? 1) - 1;
      if (next <= 0) this.inUse.delete(accountId);
      else this.inUse.set(accountId, next);
    };
  }

  getInUse(accountId: string): number {
    return this.inUse.get(accountId) ?? 0;
  }

  inUseSnapshot(): ReadonlyMap<string, number> {
    return this.inUse;
  }

  /** Account currently reserved by an in-flight request for `chatKey`, if any. */
  getReservedChatAccount(chatKey: string): string | undefined {
    return this.chatReservations.get(chatKey)?.accountId;
  }

  /**
   * Reserve `accountId` for `chatKey` while requests for a new chat are in flight so concurrent
   * first requests (title + answer, or subagents) all use the same account.
   * Call `release(true)` when `accountId` fails so the reservation is given up immediately.
   */
  reserveChat(chatKey: string, accountId: string): { isFirst: boolean; release: (failed?: boolean) => void } {
    const existing = this.chatReservations.get(chatKey);
    const isFirst = !existing;
    if (existing && existing.accountId === accountId) {
      existing.count++;
    } else {
      this.chatReservations.set(chatKey, { accountId, count: 1 });
    }
    let done = false;
    return {
      isFirst,
      release: (failed = false) => {
        if (done) return;
        done = true;
        const cur = this.chatReservations.get(chatKey);
        if (!cur || cur.accountId !== accountId) return;
        if (failed) {
          this.chatReservations.delete(chatKey);
          return;
        }
        cur.count--;
        if (cur.count <= 0) this.chatReservations.delete(chatKey);
      },
    };
  }

  /** Record that a new chat was just assigned to `accountId` at `nowMs`, and advance the provider's turn cursor. */
  recordNewAssignment(providerId: string, accountId: string, nowMs: number, userId?: string): void {
    const list = this.recent.get(accountId) ?? [];
    const cutoff = nowMs - RECENT_ASSIGN_WINDOW_MS;
    const pruned = list.filter((e) => e.at > cutoff);
    if (userId) {
      const userCount = pruned.filter((e) => e.userId === userId).length;
      if (userCount < MAX_RECENT_PER_USER_ACCOUNT) {
        pruned.push({ at: nowMs, userId });
      }
    } else {
      pruned.push({ at: nowMs });
    }
    this.recent.set(accountId, pruned);
    this.cursors.set(providerId, (this.cursors.get(providerId) ?? 0) + 1);
  }

  /** Advance the turn cursor for `providerId` without recording a new-chat burst (e.g. non-chat / model requests). */
  advanceCursor(providerId: string): void {
    this.cursors.set(providerId, (this.cursors.get(providerId) ?? 0) + 1);
  }

  getCursor(providerId: string): number {
    return this.cursors.get(providerId) ?? 0;
  }

  recentSnapshot(nowMs: number): ReadonlyMap<string, readonly number[]> {
    const cutoff = nowMs - RECENT_ASSIGN_WINDOW_MS;
    const out = new Map<string, number[]>();
    for (const [id, list] of this.recent) {
      const pruned = list.filter((e) => e.at > cutoff);
      if (pruned.length === 0) {
        this.recent.delete(id);
      } else {
        this.recent.set(id, pruned);
        out.set(id, pruned.map((e) => e.at));
      }
    }
    return out;
  }

  /** Clear state for a deleted account. */
  forgetAccount(accountId: string): void {
    this.inUse.delete(accountId);
    this.recent.delete(accountId);
    for (const [k, v] of this.chatReservations) {
      if (v.accountId === accountId) this.chatReservations.delete(k);
    }
  }
}

export type { HubProviderAccountLimit };
