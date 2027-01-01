import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256Hex, type AppSourceState } from "@helm/protocol";
import { APPS_CACHE_DIR } from "./company-caches";

export interface AnswerCacheKey {
  userId: string;
  appId: string;
  pageId: string;
  queryId: string;
  argsHash: string;
}

export interface CachedAnswerEntry {
  userId: string;
  appId: string;
  pageId: string;
  queryId: string;
  argsHash: string;
  fetchedAt: string;
  expiresAtMs: number;
  maxStaleAtMs: number;
  state: AppSourceState;
}

export interface AnswerCacheOptions {
  /** Base pod data directory. Cache lives in `<dataDir>/apps-cache/answers/`. Never synced. */
  dataDir?: string;
  /** Default freshness TTL in ms (default: 5 minutes). */
  defaultTtlMs?: number;
  /** Max age in ms a cached answer may still be served as stale/offline fallback (default: 24 hours). */
  maxStaleMs?: number;
  clock?: () => Date;
}

const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_MAX_STALE_MS = 24 * 60 * 60_000;
const MAX_CACHE_BYTES = 1_000_000; // 1 MB per cached source entry

/** Deterministic hash of a source's resolved query arguments/paging/filters. */
export function hashSourceArgs(args: unknown): string {
  return sha256Hex(canonicalJson(args ?? null)).slice(0, 24);
}

/** Write a JSON file atomically with strict 0600 permissions (pod-local only). Never leaves `.tmp` behind. */
export function writePrivateFile0600(filePath: string, content: string): void {
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    writeFileSync(tmp, content, { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // ignore on platforms without chmod support
    }
    renameSync(tmp, filePath);
    try {
      chmodSync(filePath, 0o600);
    } catch {
      // ignore on platforms without chmod support
    }
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore if tmp was never created or already moved
    }
    throw err;
  }
}

/** Ensure a private directory exists with mode 0700. */
export function ensurePrivateDir0700(dirPath: string): void {
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dirPath, 0o700);
  } catch {
    // ignore
  }
}

/**
 * Pod-local answer cache for Helm Apps.
 *
 * - Stored strictly on this computer under `<dataDir>/apps-cache/answers/` with mode `0600`.
 * - Never written to Core SQLite / OpLog / Hub.
 * - Scoped by `(userId, appId, pageId, queryId, argsHash)` so different users and filters never collide.
 * - Supports instant display + stale fallback when offline or when a source fails, and complete
 *   purge on Hub sign-out / offboarding.
 */
export class AppAnswerCache {
  private readonly cacheDir?: string;
  private readonly memory = new Map<string, CachedAnswerEntry>();
  private readonly defaultTtlMs: number;
  private readonly maxStaleMs: number;
  private readonly clock: () => Date;

  constructor(opts: AnswerCacheOptions = {}) {
    this.defaultTtlMs = opts.defaultTtlMs ?? DEFAULT_TTL_MS;
    this.maxStaleMs = opts.maxStaleMs ?? DEFAULT_MAX_STALE_MS;
    this.clock = opts.clock ?? (() => new Date());
    if (opts.dataDir) {
      this.cacheDir = join(opts.dataDir, APPS_CACHE_DIR, "answers");
      try {
        ensurePrivateDir0700(this.cacheDir);
      } catch {
        // An unwritable cache is only a slower app, never a crash.
      }
    }
  }

  /** Directory path on disk (for tests and diagnostics). */
  get directory(): string | undefined {
    return this.cacheDir;
  }

  private fileKey(key: AnswerCacheKey): string {
    return sha256Hex(`${key.userId}|${key.appId}|${key.pageId}|${key.queryId}|${key.argsHash}`).slice(0, 32);
  }

  private filePath(key: AnswerCacheKey): string | undefined {
    return this.cacheDir ? join(this.cacheDir, `${this.fileKey(key)}.json`) : undefined;
  }

  /** Look up a kept answer. Returns `{ entry, stale }` if within `maxStaleMs`, else `null`. */
  get(key: AnswerCacheKey): { entry: CachedAnswerEntry; stale: boolean } | null {
    const id = this.fileKey(key);
    let entry = this.memory.get(id);
    if (!entry && this.cacheDir) {
      const fp = join(this.cacheDir, `${id}.json`);
      if (existsSync(fp)) {
        try {
          const parsed = JSON.parse(readFileSync(fp, "utf8")) as CachedAnswerEntry;
          if (
            parsed &&
            parsed.userId === key.userId &&
            parsed.appId === key.appId &&
            parsed.pageId === key.pageId &&
            parsed.queryId === key.queryId &&
            parsed.argsHash === key.argsHash
          ) {
            entry = parsed;
            this.memory.set(id, entry);
          }
        } catch {
          // Corrupt cache entry: drop quietly.
          try {
            unlinkSync(fp);
          } catch {
            // ignore
          }
        }
      }
    }
    if (!entry) return null;
    const now = this.clock().getTime();
    if (now > entry.maxStaleAtMs) {
      this.deleteKey(key);
      return null;
    }
    // Times that lie in the future (e.g. after a backward clock correction) always count as old.
    const fetchedMs = Date.parse(entry.fetchedAt);
    const inFuture = !Number.isFinite(fetchedMs) || fetchedMs > now;
    return { entry, stale: inFuture || now > entry.expiresAtMs };
  }

  /** Keep the last good answer for a source + person. Disk write failures degrade quietly to in-memory cache. */
  set(key: AnswerCacheKey, state: AppSourceState, ttlMs = this.defaultTtlMs): void {
    const now = this.clock();
    const nowMs = now.getTime();
    const fetchedAt = state.fetchedAt ?? now.toISOString();
    const entry: CachedAnswerEntry = {
      ...key,
      fetchedAt,
      expiresAtMs: nowMs + ttlMs,
      maxStaleAtMs: nowMs + Math.max(ttlMs, this.maxStaleMs),
      state: { ...state, fetchedAt },
    };
    const serialized = JSON.stringify(entry);
    if (serialized.length > MAX_CACHE_BYTES) return;
    const id = this.fileKey(key);
    this.memory.set(id, entry);
    const fp = this.filePath(key);
    if (fp && this.cacheDir) {
      try {
        ensurePrivateDir0700(this.cacheDir);
        writePrivateFile0600(fp, serialized);
      } catch {
        // Cache persistence is best-effort; never fail a live page load when disk is full or unwritable.
      }
    }
  }

  deleteKey(key: AnswerCacheKey): void {
    const id = this.fileKey(key);
    this.memory.delete(id);
    const fp = this.filePath(key);
    if (fp && existsSync(fp)) {
      try {
        unlinkSync(fp);
      } catch {
        // ignore
      }
    }
  }

  /** Invalidate kept answers for an app (optionally scoped to specific queryIds). */
  invalidateApp(appId: string, queryIds?: readonly string[]): void {
    const allowed = queryIds ? new Set(queryIds) : null;
    for (const [id, entry] of [...this.memory.entries()]) {
      if (entry.appId === appId && (!allowed || allowed.has(entry.queryId))) {
        this.memory.delete(id);
      }
    }
    if (!this.cacheDir || !existsSync(this.cacheDir)) return;
    for (const file of readdirSync(this.cacheDir)) {
      if (!file.endsWith(".json")) continue;
      const fp = join(this.cacheDir, file);
      try {
        const parsed = JSON.parse(readFileSync(fp, "utf8")) as CachedAnswerEntry;
        if (parsed.appId === appId && (!allowed || allowed.has(parsed.queryId))) {
          unlinkSync(fp);
        }
      } catch {
        // ignore
      }
    }
  }

  /** Invalidate all cached auto-generated record pages (their synthetic appIds start with `app_auto`). */
  invalidateAutoPages(): void {
    for (const [id, entry] of [...this.memory.entries()]) {
      if (entry.appId.startsWith("app_auto")) this.memory.delete(id);
    }
    if (!this.cacheDir || !existsSync(this.cacheDir)) return;
    for (const file of readdirSync(this.cacheDir)) {
      if (!file.endsWith(".json")) continue;
      const fp = join(this.cacheDir, file);
      try {
        const parsed = JSON.parse(readFileSync(fp, "utf8")) as CachedAnswerEntry;
        if (parsed.appId.startsWith("app_auto")) unlinkSync(fp);
      } catch {
        // ignore
      }
    }
  }

  /** Purge all cached answers (e.g. on Hub sign-out or offboarding). */
  purgeAll(): void {
    this.memory.clear();
    if (!this.cacheDir || !existsSync(this.cacheDir)) return;
    try {
      rmSync(this.cacheDir, { recursive: true, force: true });
      ensurePrivateDir0700(this.cacheDir);
    } catch {
      // ignore on unwritable disk
    }
  }
}
