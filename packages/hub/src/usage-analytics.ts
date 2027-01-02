import type { Database } from "bun:sqlite";
import type {
  HubBirdseyeUsageOverview,
  HubUsageAnalytics,
  HubUsageBucket,
  HubUsageByAccount,
  HubUsageByModel,
  HubUsageByUser,
  HubUsageCounters,
  HubUsageFilterOptions,
  HubUsageHourlyPoint,
  HubUsageKind,
  HubUsageLogRow,
  HubUsageLogs,
  HubUsageTimeseriesPoint,
} from "@helm/protocol";
import {
  cacheHitRate,
  monthStart,
  queryBirdseyeUsageOverview,
  roundUsd,
  USAGE_AGG_SQL,
  type BirdseyeUsageOptions,
  type UsageAggRow,
} from "./db";

/**
 * Read-side queries behind `GET /api/usage/analytics` and `GET /api/usage/logs`.
 *
 * Every query runs against `hub_usage_logs` with the same filter (time range +
 * optional user / provider / model / kind / service tier / upstream). `''` in
 * `service_tier` / `upstream` (unknown, or rows logged before migration 5) is
 * exposed — and filtered — as `"unspecified"`.
 */

export const UNSPECIFIED = "unspecified";
/** Upper bound on gap-filled timeseries buckets (30 days of hours is 720). */
export const MAX_TIMESERIES_BUCKETS = 800;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;

export interface UsageFilter {
  since: string;
  until: string;
  userId?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  kind?: string | undefined;
  serviceTier?: string | undefined;
  upstream?: string | undefined;
}

type Params = Record<string, string | number>;

/** WHERE clause for `f`. `dimensions: false` keeps only the time range + user scope (filter options). */
function whereFor(f: UsageFilter, opts: { dimensions?: boolean; userScope?: string | undefined } = {}): { sql: string; params: Params } {
  const clauses = ["created_at >= $since", "created_at <= $until"];
  const params: Params = { since: f.since, until: f.until };
  const userId = opts.dimensions === false ? opts.userScope : f.userId;
  if (userId) {
    clauses.push("user_id = $userId");
    params.userId = userId;
  }
  if (opts.dimensions !== false) {
    const eq = (column: string, key: string, value: string | undefined, unspecifiable = false) => {
      if (!value) return;
      clauses.push(`${column} = $${key}`);
      params[key] = unspecifiable && value === UNSPECIFIED ? "" : value;
    };
    eq("provider", "provider", f.provider);
    eq("model", "model", f.model);
    eq("kind", "kind", f.kind);
    eq("service_tier", "serviceTier", f.serviceTier, true);
    eq("upstream", "upstream", f.upstream, true);
  }
  return { sql: clauses.join(" AND "), params };
}

/** Same clause with every column qualified by `alias.` (for joins with hub_users). */
const qualify = (sql: string, alias: string): string =>
  sql.replace(/\b(created_at|user_id|provider|model|kind|service_tier|upstream)\b(?= [=<>])/g, `${alias}.$1`);

const toCounters = (r: UsageAggRow | null | undefined): HubUsageCounters => {
  const input = r?.input_tokens ?? 0;
  const cacheRead = r?.cache_read_tokens ?? 0;
  return {
    requests: r?.requests ?? 0,
    errors: r?.errors ?? 0,
    inputTokens: input,
    outputTokens: r?.output_tokens ?? 0,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: r?.cache_write_tokens ?? 0,
    reasoningTokens: r?.reasoning_tokens ?? 0,
    cacheHitRate: cacheHitRate(cacheRead, input),
    audioSeconds: Math.round((r?.audio_seconds ?? 0) * 1000) / 1000,
    estimatedCostUsd: roundUsd(r?.cost ?? 0),
    estimatedCacheSavingsUsd: roundUsd(r?.cache_savings ?? 0),
  };
};

const ms = (v: number | null | undefined): number | null => (v == null ? null : Math.round(v));
const label = (v: string): string => v || UNSPECIFIED;

/** Clamp a client timezone offset (minutes east of UTC) to a valid integer. */
export function normalizeTzOffset(value: string | number | undefined): number {
  const n = typeof value === "number" ? value : Number.parseInt(value ?? "", 10);
  if (!Number.isFinite(n)) return 0;
  return Math.max(-840, Math.min(840, Math.trunc(n)));
}

/** SQLite expression mapping `created_at` to its bucket start (UTC ISO, `.000Z`), honoring a fixed tz offset. */
function bucketSql(bucket: HubUsageBucket, tz: number): string {
  const fwd = `'${tz >= 0 ? "+" : ""}${tz} minutes'`;
  const back = `'${-tz >= 0 ? "+" : ""}${-tz} minutes'`;
  const local = bucket === "hour" ? `strftime('%Y-%m-%d %H:00:00', created_at, ${fwd})` : `date(created_at, ${fwd})`;
  return `strftime('%Y-%m-%dT%H:%M:%S.000Z', ${local}, ${back})`;
}

/** Bucket start (UTC ms) containing `t`, in the same fixed-offset local time as `bucketSql`. */
export function bucketStart(t: number, bucket: HubUsageBucket, tz: number): number {
  const shift = tz * 60_000;
  const size = bucket === "hour" ? HOUR_MS : DAY_MS;
  return Math.floor((t + shift) / size) * size - shift;
}

/** `hour` for spans up to 48h, `day` beyond. */
export function autoBucket(since: string, until: string): HubUsageBucket {
  return Date.parse(until) - Date.parse(since) <= 48 * HOUR_MS ? "hour" : "day";
}

const countBuckets = (from: number, to: number, bucket: HubUsageBucket): number =>
  Math.floor((to - from) / (bucket === "hour" ? HOUR_MS : DAY_MS)) + 1;

export interface AnalyticsOptions {
  bucket?: HubUsageBucket | undefined;
  tzOffsetMinutes?: number | undefined;
  /** Non-admin callers: the only user whose rows (and filter options) are visible. */
  userScope?: string | undefined;
}

export function usageAnalytics(db: Database, f: UsageFilter, opts: AnalyticsOptions = {}): Omit<HubUsageAnalytics, "quota"> {
  const tz = normalizeTzOffset(opts.tzOffsetMinutes);
  const w = whereFor(f);
  const lw = { sql: qualify(w.sql, "l"), params: w.params };
  const all = <T>(sql: string, params: Params = w.params): T[] => db.query(sql).all(params) as T[];
  const one = <T>(sql: string, params: Params = w.params): T | null => db.query(sql).get(params) as T | null;

  // -- totals ---------------------------------------------------------------
  const totalsRow = one<UsageAggRow & { avg_ttft: number | null; users: number; models: number; first: string | null }>(
    `SELECT ${USAGE_AGG_SQL}, AVG(ttft_ms) AS avg_ttft, COUNT(DISTINCT user_id) AS users,
       COUNT(DISTINCT CASE WHEN model != '' THEN provider || '/' || model END) AS models, MIN(created_at) AS first
     FROM hub_usage_logs WHERE ${w.sql}`,
  );
  const base = toCounters(totalsRow);
  const latencyCount = one<{ n: number }>(`SELECT COUNT(*) AS n FROM hub_usage_logs WHERE ${w.sql} AND latency_ms > 0`)?.n ?? 0;
  const p95 =
    latencyCount > 0
      ? (one<{ v: number }>(`SELECT latency_ms AS v FROM hub_usage_logs WHERE ${w.sql} AND latency_ms > 0 ORDER BY latency_ms LIMIT 1 OFFSET $off`, {
          ...w.params,
          off: Math.max(0, Math.ceil(latencyCount * 0.95) - 1),
        })?.v ?? null)
      : null;

  // -- breakdowns -------------------------------------------------------------
  const byUpstreamRows = all<UsageAggRow & { key: string }>(
    `SELECT upstream AS key, ${USAGE_AGG_SQL} FROM hub_usage_logs WHERE ${w.sql} GROUP BY upstream ORDER BY cost DESC, requests DESC`,
  );
  const byUpstream = byUpstreamRows.map((r) => ({ upstream: label(r.key), ...toCounters(r) }));
  const byServiceTier = all<UsageAggRow & { key: string }>(
    `SELECT service_tier AS key, ${USAGE_AGG_SQL} FROM hub_usage_logs WHERE ${w.sql} GROUP BY service_tier ORDER BY requests DESC, cost DESC`,
  ).map((r) => ({ serviceTier: label(r.key), ...toCounters(r) }));
  const byModel: HubUsageByModel[] = all<UsageAggRow & { provider: string; model: string; kind: HubUsageKind }>(
    `SELECT provider, model, kind, ${USAGE_AGG_SQL} FROM hub_usage_logs WHERE ${w.sql}
     GROUP BY provider, model, kind ORDER BY cost DESC, (SUM(input_tokens) + SUM(output_tokens)) DESC`,
  ).map((r) => ({ provider: r.provider, model: r.model, kind: r.kind, ...toCounters(r), avgLatencyMs: ms(r.avg_latency) }));

  const byAccount: HubUsageByAccount[] | undefined = opts.userScope
    ? undefined
    : all<UsageAggRow & { provider: string; account_id: string | null; label: string | null; email: string | null }>(
        `SELECT l.provider, l.account_id, MAX(a.label) AS label, MAX(a.email) AS email, ${USAGE_AGG_SQL}
         FROM hub_usage_logs l LEFT JOIN hub_provider_accounts a ON a.id = l.account_id
         WHERE ${lw.sql} AND l.account_id IS NOT NULL
         GROUP BY l.provider, l.account_id
         ORDER BY l.provider ASC, cost DESC, (SUM(l.input_tokens) + SUM(l.output_tokens)) DESC`,
        lw.params,
      ).map((r) => ({
        provider: r.provider,
        accountId: r.account_id,
        accountLabel: r.label || r.email || r.account_id || UNSPECIFIED,
        accountEmail: r.email ?? null,
        ...toCounters(r),
      }));

  const userRows = all<
    UsageAggRow & {
      user_id: string;
      name: string | null;
      email: string | null;
      limit_: number | null;
      limit_5h: number | null;
      limit_weekly: number | null;
      limit_monthly: number | null;
      last: string;
    }
  >(
    `SELECT l.user_id, MAX(u.name) AS name, MAX(u.email) AS email, MAX(u.monthly_token_limit) AS limit_,
       MAX(u.limit_5h_usd) AS limit_5h, MAX(u.limit_weekly_usd) AS limit_weekly, MAX(u.limit_monthly_usd) AS limit_monthly,
       MAX(l.created_at) AS last, ${USAGE_AGG_SQL}
     FROM hub_usage_logs l LEFT JOIN hub_users u ON u.id = l.user_id WHERE ${lw.sql}
     GROUP BY l.user_id ORDER BY (SUM(l.input_tokens) + SUM(l.output_tokens)) DESC, cost DESC`,
    lw.params,
  );
  const topModels = new Map<string, HubUsageByUser["topModels"]>();
  for (const r of all<{ user_id: string; provider: string; model: string; tokens: number; requests: number }>(
    `SELECT user_id, provider, model, SUM(input_tokens + output_tokens) AS tokens, SUM(requests) AS requests
     FROM hub_usage_logs WHERE ${w.sql} GROUP BY user_id, provider, model ORDER BY tokens DESC, requests DESC`,
  )) {
    const list = topModels.get(r.user_id) ?? [];
    if (list.length < 3) list.push({ provider: r.provider, model: r.model, tokens: r.tokens ?? 0, requests: r.requests ?? 0 });
    topModels.set(r.user_id, list);
  }
  const usedThisMonth = new Map<string, number>();
  if (userRows.length) {
    for (const r of db
      .query("SELECT user_id, SUM(input_tokens + output_tokens) AS n FROM hub_usage_logs WHERE created_at >= ? GROUP BY user_id")
      .all(monthStart()) as { user_id: string; n: number | null }[]) {
      usedThisMonth.set(r.user_id, r.n ?? 0);
    }
  }
  const byUser: HubUsageByUser[] = userRows.map((r) => ({
    userId: r.user_id,
    userName: r.name ?? r.user_id,
    email: r.email ?? "",
    ...toCounters(r),
    monthlyTokenLimit: r.limit_ ?? null,
    usedThisMonth: usedThisMonth.get(r.user_id) ?? 0,
    limit5hUsd: r.limit_5h ?? null,
    limitWeeklyUsd: r.limit_weekly ?? null,
    limitMonthlyUsd: r.limit_monthly ?? null,
    topModels: topModels.get(r.user_id) ?? [],
    lastUsedAt: r.last ?? null,
  }));

  // -- time series ------------------------------------------------------------
  const sinceMs = Date.parse(f.since);
  const untilMs = Date.parse(f.until);
  let bucket = opts.bucket ?? autoBucket(f.since, f.until);
  const firstMs = totalsRow?.first ? Date.parse(totalsRow.first) : untilMs;
  // "All time" ranges start at the first row instead of filling decades of empty buckets.
  let fillFrom = countBuckets(sinceMs, untilMs, bucket) <= MAX_TIMESERIES_BUCKETS ? sinceMs : Math.max(sinceMs, firstMs);
  if (bucket === "hour" && countBuckets(fillFrom, untilMs, "hour") > MAX_TIMESERIES_BUCKETS) bucket = "day";
  if (countBuckets(fillFrom, untilMs, bucket) > MAX_TIMESERIES_BUCKETS) fillFrom = Math.max(fillFrom, untilMs - (MAX_TIMESERIES_BUCKETS - 1) * DAY_MS);

  const seriesRows = all<UsageAggRow & { b: string }>(
    `SELECT ${bucketSql(bucket, tz)} AS b, ${USAGE_AGG_SQL} FROM hub_usage_logs WHERE ${w.sql} GROUP BY b ORDER BY b`,
  );
  const byBucket = new Map(seriesRows.map((r) => [r.b, r]));
  const timeseries: HubUsageTimeseriesPoint[] = [];
  const step = bucket === "hour" ? HOUR_MS : DAY_MS;
  for (let t = bucketStart(fillFrom, bucket, tz); t <= untilMs; t += step) {
    const key = new Date(t).toISOString();
    timeseries.push({ bucket: key, ...toCounters(byBucket.get(key)) });
    byBucket.delete(key);
  }
  // Rows outside the filled window (clock skew, capped ranges) are still reported, in order.
  if (byBucket.size) {
    for (const [key, r] of byBucket) timeseries.push({ bucket: key, ...toCounters(r) });
    timeseries.sort((a, b) => a.bucket.localeCompare(b.bucket));
  }

  const hourlySeries: HubUsageHourlyPoint[] = all<UsageAggRow & { h: string }>(
    `SELECT ${bucketSql("hour", tz)} AS h, ${USAGE_AGG_SQL} FROM hub_usage_logs WHERE ${w.sql} GROUP BY h ORDER BY h`,
  ).map((r) => {
    const c = toCounters(r);
    return {
      hourIso: r.h,
      requests: c.requests,
      errors: c.errors,
      inputTokens: c.inputTokens,
      outputTokens: c.outputTokens,
      cacheReadTokens: c.cacheReadTokens,
      estimatedCostUsd: c.estimatedCostUsd,
    };
  });

  const cliProxyCostUsd = roundUsd(
    byUpstream
      .filter((r) => r.upstream === "cliproxyapi" || r.upstream.startsWith("native:"))
      .reduce((sum, r) => sum + r.estimatedCostUsd, 0),
  );
  const directCostUsd = byUpstream.find((r) => r.upstream === "direct")?.estimatedCostUsd ?? 0;
  return {
    since: f.since,
    until: f.until,
    bucket,
    tzOffsetMinutes: tz,
    totals: {
      ...base,
      errorRate: base.requests > 0 ? base.errors / base.requests : 0,
      avgLatencyMs: ms(totalsRow?.avg_latency),
      p95LatencyMs: p95,
      avgTtftMs: ms(totalsRow?.avg_ttft),
      activeUsers: totalsRow?.users ?? 0,
      activeModels: totalsRow?.models ?? 0,
      cliProxyCostUsd,
      directCostUsd,
    },
    timeseries,
    hourlySeries,
    byUser,
    byModel,
    byServiceTier,
    byUpstream,
    ...(byAccount ? { byAccount } : {}),
    filterOptions: usageFilterOptions(db, f, opts.userScope),
  };
}

/** Values for every filter dropdown over the selected time range — never narrowed by the other dimension filters. */
export function usageFilterOptions(db: Database, f: UsageFilter, userScope: string | undefined): HubUsageFilterOptions {
  const w = whereFor(f, { dimensions: false, userScope });
  const distinct = (column: string): string[] =>
    (db.query(`SELECT DISTINCT ${column} AS v FROM hub_usage_logs WHERE ${w.sql} ORDER BY v`).all(w.params) as { v: string }[]).map((r) => r.v);
  const users = userScope
    ? (db.query("SELECT id, name, email FROM hub_users WHERE id = ?").all(userScope) as { id: string; name: string; email: string }[])
    : (db
        .query(
          `SELECT id, name, email FROM hub_users
           UNION SELECT DISTINCT user_id, user_id, '' FROM hub_usage_logs WHERE ${w.sql} AND user_id NOT IN (SELECT id FROM hub_users)
           ORDER BY 2 COLLATE NOCASE`,
        )
        .all(w.params) as { id: string; name: string; email: string }[]);
  const labelled = (values: string[]) => [...new Set(values.map(label))].sort();
  return {
    users: users.map((u) => ({ id: u.id, name: u.name, email: u.email })),
    providers: distinct("provider"),
    models: distinct("model").filter(Boolean),
    kinds: distinct("kind"),
    serviceTiers: labelled(distinct("service_tier")),
    upstreams: labelled(distinct("upstream")),
  };
}

interface LogDbRow {
  id: string;
  created_at: string;
  user_id: string;
  name: string | null;
  email: string | null;
  kind: HubUsageKind;
  provider: string;
  model: string;
  service_tier: string;
  upstream: string;
  account_id: string | null;
  status_code: number;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  audio_seconds: number;
  estimated_cost_usd: number;
  latency_ms: number;
  ttft_ms: number | null;
}

/** Individual request rows, newest first. */
export function usageLogs(
  db: Database,
  f: UsageFilter,
  limit: number,
  offset: number,
  opts: { includeAccountId?: boolean } = {},
): HubUsageLogs {
  const includeAccountId = opts.includeAccountId !== false;
  const w = whereFor(f);
  const total = (db.query(`SELECT COUNT(*) AS n FROM hub_usage_logs WHERE ${w.sql}`).get(w.params) as { n: number }).n;
  const rows = db
    .query(
      `SELECT l.id, l.created_at, l.user_id, u.name, u.email, l.kind, l.provider, l.model, l.service_tier, l.upstream, l.account_id, l.status_code,
         l.requests, l.input_tokens, l.output_tokens, l.cache_read_tokens, l.cache_write_tokens, l.reasoning_tokens, l.audio_seconds,
         l.estimated_cost_usd, l.latency_ms, l.ttft_ms
       FROM hub_usage_logs l LEFT JOIN hub_users u ON u.id = l.user_id
       WHERE ${qualify(w.sql, "l")} ORDER BY l.created_at DESC, l.id DESC LIMIT $limit OFFSET $offset`,
    )
    .all({ ...w.params, limit, offset }) as LogDbRow[];
  return {
    total,
    limit,
    offset,
    rows: rows.map(
      (r): HubUsageLogRow => ({
        id: r.id,
        createdAt: r.created_at,
        userId: r.user_id,
        userName: r.name ?? r.user_id,
        email: r.email ?? "",
        kind: r.kind,
        provider: r.provider,
        model: r.model,
        serviceTier: r.service_tier,
        upstream: r.upstream,
        ...(includeAccountId && r.account_id ? { accountId: r.account_id } : {}),
        statusCode: r.status_code,
        requests: r.requests,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens,
        cacheWriteTokens: r.cache_write_tokens,
        reasoningTokens: r.reasoning_tokens,
        cacheHitRate: cacheHitRate(r.cache_read_tokens, r.input_tokens),
        audioSeconds: r.audio_seconds,
        estimatedCostUsd: roundUsd(r.estimated_cost_usd),
        latencyMs: r.latency_ms,
        ttftMs: r.ttft_ms,
      }),
    ),
  };
}

/** Bird's-eye overview of all users' usage, live rolling 5h/weekly USD budgets, and provider splits. */
export function birdseyeUsageOverview(db: Database, opts?: BirdseyeUsageOptions): HubBirdseyeUsageOverview {
  return queryBirdseyeUsageOverview(db, opts);
}
