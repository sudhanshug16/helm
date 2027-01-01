import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PairedDevice, PairTicketKind, PairTicketStatus } from "@helm/protocol";

export const PAIR_TICKET_TTL_MS = 10 * 60_000;
export const DEVICE_TOKEN_PREFIX = "hp_";
export const TICKET_PREFIX = "pt_";

const LAST_USED_THROTTLE_MS = 60_000;
const REPLICATED_DEVICES_KEY = "mesh.pairedDevices";

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function randomSecret(prefix: string, bytes: number): string {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`;
}

export interface ReplicatedDeviceRecord {
  id: string;
  name: string;
  kind: PairTicketKind;
  tokenHash: string;
  createdAt: string;
  lastUsedAt?: string;
  revokedAt?: string;
}

export interface ReplicatedSettingsSink {
  get<T>(key: string, fallback: T): T;
  set(key: string, value: unknown): void;
}

export interface CreatedPairingTicket {
  ticketId: string;
  ticket: string;
  kind: PairTicketKind;
  expiresAt: string;
}

export interface PairingTicketStatusInfo {
  ticketId: string;
  kind: PairTicketKind;
  status: PairTicketStatus;
  expiresAt: string;
  deviceId?: string;
  deviceName?: string;
  usedAt?: string;
}

export type PairingExchangeOutcome =
  | {
      ok: true;
      ticketId: string;
      kind: PairTicketKind;
      deviceId: string;
      deviceName: string;
      token: string;
      usedAt: string;
    }
  | {
      ok: false;
      code: "invalid" | "used" | "cancelled" | "expired" | "wrong_kind";
      status: 401 | 403 | 410;
      error: string;
    };

export interface PairingStoreOptions {
  /** SQLite file path (or `":memory:"`). Defaults to `<dataDir>/pairing.sqlite` when `dataDir` is set. */
  dbPath?: string;
  dataDir?: string;
  /** Clock provider (defaults to `() => Date.now()`). */
  now?: () => number;
  /** Optional replicated `core.settings` mirror so per-device token hashes + revocations sync across solo mesh peers. */
  replicatedSettings?: ReplicatedSettingsSink;
}

/**
 * Persistent SQLite store for one-time pairing tickets and per-device access tokens.
 *
 * Security invariants:
 * - Only SHA-256 hashes of tickets and device tokens are stored (never raw secrets).
 * - Ticket redemption runs inside a `BEGIN IMMEDIATE` SQLite transaction with a single atomic
 *   `UPDATE ... WHERE used_at IS NULL AND cancelled_at IS NULL` check, so two concurrent
 *   requests racing for the same ticket can never both succeed.
 * - Survives `helmd` restarts in `<dataDir>/pairing.sqlite` (mode 0600).
 */
export class PairingStore {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly replicated?: ReplicatedSettingsSink;
  private closed = false;

  constructor(opts: PairingStoreOptions = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.replicated = opts.replicatedSettings;
    const dbPath = opts.dbPath ?? (opts.dataDir ? join(opts.dataDir, "pairing.sqlite") : ":memory:");
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (dbPath !== ":memory:") {
      this.db.exec("PRAGMA journal_mode = WAL;");
      try {
        chmodSync(dbPath, 0o600);
      } catch {
        // Ignore on platforms where chmod is unsupported
      }
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pairing_tickets (
        id TEXT PRIMARY KEY,
        token_hash TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        cancelled_at TEXT,
        device_id TEXT,
        device_name TEXT
      );
      CREATE TABLE IF NOT EXISTS paired_devices (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        created_at TEXT NOT NULL,
        last_used_at TEXT,
        revoked_at TEXT
      );
    `);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }

  createTicket(kind: PairTicketKind, opts: { ttlMs?: number; nowMs?: number } = {}): CreatedPairingTicket {
    const nowMs = opts.nowMs ?? this.now();
    const ttlMs = opts.ttlMs ?? PAIR_TICKET_TTL_MS;
    const ticketId = `tkt_${randomBytes(12).toString("hex")}`;
    const ticket = randomSecret(TICKET_PREFIX, 24);
    const createdAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();
    this.db
      .query(
        `INSERT INTO pairing_tickets (id, token_hash, kind, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(ticketId, sha256Hex(ticket), kind, createdAt, expiresAt);
    return { ticketId, ticket, kind, expiresAt };
  }

  getTicketStatus(ticketId: string, nowMs = this.now()): PairingTicketStatusInfo | null {
    const row = this.db
      .query(
        `SELECT id, kind, expires_at, used_at, cancelled_at, device_id, device_name
         FROM pairing_tickets WHERE id = ?`,
      )
      .get(ticketId) as
      | {
          id: string;
          kind: PairTicketKind;
          expires_at: string;
          used_at: string | null;
          cancelled_at: string | null;
          device_id: string | null;
          device_name: string | null;
        }
      | null;
    if (!row) return null;
    let status: PairTicketStatus = "pending";
    if (row.used_at) status = "used";
    else if (row.cancelled_at) status = "cancelled";
    else if (Date.parse(row.expires_at) <= nowMs) status = "expired";
    return {
      ticketId: row.id,
      kind: row.kind,
      status,
      expiresAt: row.expires_at,
      ...(row.device_id ? { deviceId: row.device_id } : {}),
      ...(row.device_name ? { deviceName: row.device_name } : {}),
      ...(row.used_at ? { usedAt: row.used_at } : {}),
    };
  }

  cancelTicket(ticketId: string, nowMs = this.now()): boolean {
    const res = this.db
      .query(
        `UPDATE pairing_tickets
         SET cancelled_at = ?
         WHERE id = ? AND used_at IS NULL AND cancelled_at IS NULL`,
      )
      .run(new Date(nowMs).toISOString(), ticketId);
    return res.changes > 0;
  }

  exchangeTicket(
    rawTicket: string,
    deviceName: string,
    requestedKind?: PairTicketKind,
    nowMs = this.now(),
  ): PairingExchangeOutcome {
    const trimmedTicket = rawTicket.trim();
    if (!trimmedTicket) {
      return { ok: false, code: "invalid", status: 401, error: "This pairing code is not valid. Make a new one on your computer." };
    }
    const cleanName = deviceName.trim().slice(0, 80) || "Device";
    const hash = sha256Hex(trimmedTicket);
    const nowIso = new Date(nowMs).toISOString();

    const tx = this.db.transaction((): PairingExchangeOutcome => {
      const row = this.db
        .query(
          `SELECT id, kind, expires_at, used_at, cancelled_at
           FROM pairing_tickets WHERE token_hash = ?`,
        )
        .get(hash) as
        | {
            id: string;
            kind: PairTicketKind;
            expires_at: string;
            used_at: string | null;
            cancelled_at: string | null;
          }
        | null;

      if (!row) {
        return { ok: false, code: "invalid", status: 401, error: "This pairing code is not valid. Make a new one on your computer." };
      }
      if (row.used_at) {
        return { ok: false, code: "used", status: 410, error: "This pairing code was already used. Make a new one on your computer." };
      }
      if (row.cancelled_at) {
        return { ok: false, code: "cancelled", status: 410, error: "This pairing code was cancelled. Open Add phone or Add a computer to make a new one." };
      }
      if (Date.parse(row.expires_at) <= nowMs) {
        return { ok: false, code: "expired", status: 410, error: "This pairing code has expired. Make a new one on your computer." };
      }
      if (requestedKind === "computer" && row.kind === "phone") {
        return { ok: false, code: "wrong_kind", status: 403, error: "This pairing code is for a phone, not a computer." };
      }

      const deviceId = `dev_${randomBytes(12).toString("hex")}`;
      const token = randomSecret(DEVICE_TOKEN_PREFIX, 32);
      const tokenHash = sha256Hex(token);

      const updated = this.db
        .query(
          `UPDATE pairing_tickets
           SET used_at = ?, device_id = ?, device_name = ?
           WHERE id = ? AND used_at IS NULL AND cancelled_at IS NULL`,
        )
        .run(nowIso, deviceId, cleanName, row.id);
      if (updated.changes !== 1) {
        return { ok: false, code: "used", status: 410, error: "This pairing code was already used. Make a new one on your computer." };
      }

      this.db
        .query(
          `INSERT INTO paired_devices (id, name, kind, token_hash, created_at, last_used_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(deviceId, cleanName, row.kind, tokenHash, nowIso, nowIso);

      return {
        ok: true,
        ticketId: row.id,
        kind: row.kind,
        deviceId,
        deviceName: cleanName,
        token,
        usedAt: nowIso,
      };
    });

    const outcome = tx.immediate();
    if (outcome.ok) {
      this.syncReplicatedDevice({
        id: outcome.deviceId,
        name: outcome.deviceName,
        kind: outcome.kind,
        tokenHash: sha256Hex(outcome.token),
        createdAt: outcome.usedAt,
        lastUsedAt: outcome.usedAt,
      });
    }
    return outcome;
  }

  verifyDeviceToken(token: string, nowMs = this.now()): { id: string; name: string; kind: PairTicketKind } | null {
    if (!token.startsWith(DEVICE_TOKEN_PREFIX)) return null;
    const hash = sha256Hex(token);

    // Check replicated revocations first so a device removed on another mesh computer is rejected immediately.
    const replicatedMap = this.readReplicatedMap();
    const row = this.db
      .query(
        `SELECT id, name, kind, last_used_at, revoked_at
         FROM paired_devices WHERE token_hash = ?`,
      )
      .get(hash) as
      | {
          id: string;
          name: string;
          kind: PairTicketKind;
          last_used_at: string | null;
          revoked_at: string | null;
        }
      | null;

    if (row) {
      if (row.revoked_at) return null;
      const rep = replicatedMap[row.id];
      if (rep?.revokedAt) return null;
      const lastMs = row.last_used_at ? Date.parse(row.last_used_at) : 0;
      if (!lastMs || nowMs - lastMs >= LAST_USED_THROTTLE_MS) {
        this.db.query(`UPDATE paired_devices SET last_used_at = ? WHERE id = ?`).run(new Date(nowMs).toISOString(), row.id);
      }
      return { id: row.id, name: row.name, kind: row.kind };
    }

    // Fallback to replicated hash from a paired solo-mesh computer (never raw tokens).
    for (const rec of Object.values(replicatedMap)) {
      if (!rec.revokedAt && rec.tokenHash === hash) {
        return { id: rec.id, name: rec.name, kind: rec.kind };
      }
    }
    return null;
  }

  listDevices(): PairedDevice[] {
    const byId = new Map<string, PairedDevice>();
    const replicatedMap = this.readReplicatedMap();
    const rows = this.db
      .query(
        `SELECT id, name, kind, created_at, last_used_at, revoked_at
         FROM paired_devices ORDER BY created_at DESC`,
      )
      .all() as {
      id: string;
      name: string;
      kind: PairTicketKind;
      created_at: string;
      last_used_at: string | null;
      revoked_at: string | null;
    }[];
    const locallyRevoked = new Set<string>();
    for (const row of rows) {
      if (row.revoked_at || replicatedMap[row.id]?.revokedAt) {
        locallyRevoked.add(row.id);
        continue;
      }
      byId.set(row.id, {
        id: row.id,
        name: row.name,
        kind: row.kind,
        createdAt: row.created_at,
        ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
      });
    }
    for (const rec of Object.values(replicatedMap)) {
      if (rec.revokedAt || locallyRevoked.has(rec.id) || byId.has(rec.id)) continue;
      byId.set(rec.id, {
        id: rec.id,
        name: rec.name,
        kind: rec.kind,
        createdAt: rec.createdAt,
        ...(rec.lastUsedAt ? { lastUsedAt: rec.lastUsedAt } : {}),
      });
    }
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  removeDevice(id: string, nowMs = this.now()): boolean {
    const nowIso = new Date(nowMs).toISOString();
    const localRes = this.db
      .query(`UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
      .run(nowIso, id);
    let repChanged = false;
    if (this.replicated) {
      const map = this.readReplicatedMap();
      const existing = map[id];
      if (existing && !existing.revokedAt) {
        map[id] = { ...existing, revokedAt: nowIso };
        this.replicated.set(REPLICATED_DEVICES_KEY, map);
        repChanged = true;
      }
    }
    return localRes.changes > 0 || repChanged;
  }

  private readReplicatedMap(): Record<string, ReplicatedDeviceRecord> {
    if (!this.replicated) return {};
    try {
      const raw = this.replicated.get<Record<string, ReplicatedDeviceRecord> | null>(REPLICATED_DEVICES_KEY, null);
      return raw && typeof raw === "object" ? { ...raw } : {};
    } catch {
      return {};
    }
  }

  private syncReplicatedDevice(record: ReplicatedDeviceRecord): void {
    if (!this.replicated) return;
    try {
      const map = this.readReplicatedMap();
      map[record.id] = record;
      this.replicated.set(REPLICATED_DEVICES_KEY, map);
    } catch {
      // Best-effort sync to replicated core settings; local SQLite remains authoritative
    }
  }
}

export interface PairingRateLimitOptions {
  /** Time window for counting wrong guesses (default 10 minutes). */
  windowMs?: number;
  /** Max wrong guesses per IP before hard 429 lockout (default 5). */
  maxFailuresPerIp?: number;
  /** Max wrong guesses globally across all IPs before hard 429 lockout (default 20). */
  maxFailuresGlobal?: number;
  /** Initial progressive delay after the first wrong guess (default 250ms). */
  baseDelayMs?: number;
  /** Cap on progressive delay per wrong guess (default 4000ms). */
  maxDelayMs?: number;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

/**
 * Slows down and blocks brute-force guesses against `POST /api/pair/exchange`.
 * Every wrong guess incurs exponential backoff (`baseDelayMs * 2^(n-1)`) and
 * exceeds `maxFailuresPerIp` → HTTP 429 with `Retry-After`.
 */
export class PairingRateLimiter {
  private readonly windowMs: number;
  private readonly maxFailuresPerIp: number;
  private readonly maxFailuresGlobal: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly now: () => number;
  private readonly byIp = new Map<string, number[]>();
  private globalFailures: number[] = [];

  constructor(opts: PairingRateLimitOptions = {}) {
    this.windowMs = opts.windowMs ?? 10 * 60_000;
    this.maxFailuresPerIp = opts.maxFailuresPerIp ?? 5;
    this.maxFailuresGlobal = opts.maxFailuresGlobal ?? 20;
    this.baseDelayMs = opts.baseDelayMs ?? 250;
    this.maxDelayMs = opts.maxDelayMs ?? 4000;
    this.now = opts.now ?? (() => Date.now());
  }

  private prune(list: number[], nowMs: number): number[] {
    const cutoff = nowMs - this.windowMs;
    return list.filter((t) => t > cutoff);
  }

  /** Check before processing an exchange request. Returns `retryAfterSec` when blocked. */
  checkBlocked(ip: string): { blocked: boolean; retryAfterSec: number } {
    const nowMs = this.now();
    this.globalFailures = this.prune(this.globalFailures, nowMs);
    const ipList = this.prune(this.byIp.get(ip) ?? [], nowMs);
    if (ipList.length === 0) this.byIp.delete(ip);
    else this.byIp.set(ip, ipList);

    if (ipList.length >= this.maxFailuresPerIp) {
      const oldest = ipList[0] ?? nowMs;
      return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)) };
    }
    if (this.globalFailures.length >= this.maxFailuresGlobal) {
      const oldest = this.globalFailures[0] ?? nowMs;
      return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)) };
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  /** Record a failed attempt and return how many milliseconds to delay the response. */
  recordFailure(ip: string): { delayMs: number; failures: number; blocked: boolean; retryAfterSec: number } {
    const nowMs = this.now();
    const ipList = this.prune(this.byIp.get(ip) ?? [], nowMs);
    ipList.push(nowMs);
    this.byIp.set(ip, ipList);
    this.globalFailures = this.prune(this.globalFailures, nowMs);
    this.globalFailures.push(nowMs);

    const failures = ipList.length;
    const delayMs = this.baseDelayMs > 0
      ? Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** Math.max(0, failures - 1))
      : 0;
    const blocked = failures >= this.maxFailuresPerIp || this.globalFailures.length >= this.maxFailuresGlobal;
    const oldest = ipList[0] ?? nowMs;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
    return { delayMs, failures, blocked, retryAfterSec };
  }

  /** Clear an IP's failed guesses after a legitimate exchange. */
  recordSuccess(ip: string): void {
    this.byIp.delete(ip);
  }
}
