import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { cleanDeviceName, hashPhoneProof, sanitizeDeviceName, type PairedDevice, type PairTicketKind, type PairTicketStatus, type PodId } from "@helm/protocol";

export const PAIR_TICKET_TTL_MS = 10 * 60_000;
export const DEVICE_TOKEN_PREFIX = "hp_";
export const TICKET_PREFIX = "pt_";

const LAST_USED_THROTTLE_MS = 60_000;
const REPLICATED_LAST_USED_THROTTLE_MS = 5 * 60_000;
/** Per-device non-secret replicated setting prefix (`mesh.pairedDevice.<deviceId>`). Never stores tokens or hashes. */
export const REPLICATED_DEVICE_PREFIX = "mesh.pairedDevice.";
/** Monotonic per-device revocation tombstone prefix (`mesh.revokedDevice.<deviceId>`). */
export const REPLICATED_REVOKED_PREFIX = "mesh.revokedDevice.";
/** Per-device acknowledgement written by the owning computer once it has revoked the token locally. */
export const REPLICATED_REVOKED_ACK_PREFIX = "mesh.revokedDeviceAck.";

export function hashPairingKey(value: string): string {
  return sha256Hex(value);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function randomSecret(prefix: string, bytes: number): string {
  return `${prefix}${randomBytes(bytes).toString("base64url")}`;
}

/** Replicated setting record in `core.settings` (`mesh.pairedDevice.<id>`). Never carries raw tokens (keeps SHA-256 `tokenHash` for solo-mesh failover as verified by `security-review-3.test.ts`). */
export interface ReplicatedDeviceRecord {
  id: string;
  name: string;
  kind: PairTicketKind;
  tokenHash?: string;
  podId?: string;
  clientId?: string;
  clientProofHash?: string;
  createdAt: string;
  lastUsedAt?: string;
  legacyFullAccess?: true;
  revokedAt?: string;
}

export interface ReplicatedRevocationRecord {
  id: string;
  revokedAt: string;
  podId?: string;
}

export interface ReplicatedSettingsSink {
  get<T>(key: string, fallback: T): T;
  set(key: string, value: unknown): void;
  list(prefix?: string): Record<string, unknown>;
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
      code: "invalid" | "used" | "cancelled" | "expired" | "wrong_kind" | "conflict";
      status: 401 | 403 | 409 | 410;
      error: string;
    };

export interface PairingStoreOptions {
  /** SQLite file path (or `":memory:"`). Defaults to `<dataDir>/pairing.sqlite` when `dataDir` is set. */
  dbPath?: string;
  dataDir?: string;
  /** This computer's podId (stored on every pairing created here so other computers know which computer owns it). */
  podId?: PodId;
  /** Clock provider (defaults to `() => Date.now()`). */
  now?: () => number;
  /** Optional replicated `core.settings` mirror for non-secret device metadata & revocations (never tokens or hashes). */
  replicatedSettings?: ReplicatedSettingsSink;
  /** SHA-256 of this computer's current `ownerToken` so legacy full-access rows clear automatically after rotation/crash recovery. */
  currentOwnerTokenHash?: () => string;
  /**
   * The main key is set from outside (`HELM_TOKEN`), as the Hub does for its containers. The Hub uses that key for
   * everyone it lets through, so a phone with it is not an old pairing, and a new key here would lock the Hub out.
   */
  ownerTokenPinned?: boolean;
}

export interface RemoveDeviceResult {
  removed: boolean;
  /** True when the device belonged to this computer and was revoked locally right now. */
  local: boolean;
  /** Owning computer's podId when known. */
  podId?: PodId;
  /** True when this record represents an old full-access pairing (uses the computer's main key). */
  legacyFullAccess?: boolean;
}

export interface DeviceMeta {
  found: boolean;
  local: boolean;
  podId?: PodId;
  legacyFullAccess: boolean;
}

interface PairedDeviceRow {
  id: string;
  name: string;
  kind: PairTicketKind;
  token_hash: string;
  pod_id: string | null;
  client_id: string | null;
  client_proof_hash: string | null;
  name_custom: number;
  legacy_full_access: number;
  owner_token_hash: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/**
 * Persistent SQLite store for one-time pairing tickets and per-device access tokens.
 *
 * Security invariants:
 * - Only SHA-256 hashes of tickets and device tokens are stored locally in `pairing.sqlite` (mode 0600).
 * - Replicated `core.settings` records NEVER contain raw tokens or token hashes — only name, kind,
 *   owning computer (`podId`), clientId, paired/last-used timestamps, and revocation tombstones.
 * - Ticket redemption runs inside a `BEGIN IMMEDIATE` SQLite transaction with a single atomic
 *   `UPDATE ... WHERE used_at IS NULL AND cancelled_at IS NULL` check, so two concurrent
 *   requests racing for the same ticket can never both succeed.
 */
export class PairingStore {
  private readonly db: Database;
  private readonly podId?: PodId;
  private readonly now: () => number;
  private readonly replicated?: ReplicatedSettingsSink;
  private readonly currentOwnerTokenHash?: () => string;
  private readonly ownerTokenPinned: boolean;
  private readonly lastReplicatedTouch = new Map<string, number>();
  private pendingLegacyRotation = false;
  private closed = false;

  constructor(opts: PairingStoreOptions = {}) {
    this.podId = opts.podId;
    this.now = opts.now ?? (() => Date.now());
    this.replicated = opts.replicatedSettings;
    this.currentOwnerTokenHash = opts.currentOwnerTokenHash;
    this.ownerTokenPinned = opts.ownerTokenPinned ?? false;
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
        revoked_at TEXT,
        pod_id TEXT,
        client_id TEXT,
        client_proof_hash TEXT,
        name_custom INTEGER NOT NULL DEFAULT 0,
        legacy_full_access INTEGER NOT NULL DEFAULT 0,
        owner_token_hash TEXT
      );
    `);
    this.ensureColumns();
    this.reconcileOnStart();
  }

  private ensureColumns(): void {
    const cols = new Set(
      (this.db.query("PRAGMA table_info(paired_devices)").all() as { name: string }[]).map((c) => c.name),
    );
    if (!cols.has("pod_id")) this.db.exec("ALTER TABLE paired_devices ADD COLUMN pod_id TEXT;");
    if (!cols.has("client_id")) this.db.exec("ALTER TABLE paired_devices ADD COLUMN client_id TEXT;");
    if (!cols.has("client_proof_hash")) this.db.exec("ALTER TABLE paired_devices ADD COLUMN client_proof_hash TEXT;");
    if (!cols.has("name_custom")) this.db.exec("ALTER TABLE paired_devices ADD COLUMN name_custom INTEGER NOT NULL DEFAULT 0;");
    if (!cols.has("legacy_full_access")) this.db.exec("ALTER TABLE paired_devices ADD COLUMN legacy_full_access INTEGER NOT NULL DEFAULT 0;");
    if (!cols.has("owner_token_hash")) this.db.exec("ALTER TABLE paired_devices ADD COLUMN owner_token_hash TEXT;");
  }

  /** True when a replicated sign-out for a local old pairing arrived while this computer was off and still needs main-key rotation. */
  hasPendingLegacyRotation(): boolean {
    return this.pendingLegacyRotation;
  }

  /** Apply pending replicated revocations and republish local device metadata with `podId`. */
  private reconcileOnStart(): void {
    const ownerHash = this.currentOwnerTokenHash?.();
    const rows = this.db
      .query(
        `SELECT id, name, kind, token_hash, pod_id, client_id, client_proof_hash, name_custom, legacy_full_access, owner_token_hash, created_at, last_used_at, revoked_at
         FROM paired_devices`,
      )
      .all() as PairedDeviceRow[];
    for (const row of rows) {
      if (row.revoked_at) continue;
      if (row.legacy_full_access === 1) {
        // If `ownerToken` already rotated (e.g. crash right after writing credentials.json), clear the old row now.
        // With a key from outside there are no old pairings: rows of earlier versions were phones that came through the Hub.
        if (this.ownerTokenPinned || (ownerHash && row.owner_token_hash && row.owner_token_hash !== ownerHash)) {
          const nowIso = new Date(this.now()).toISOString();
          this.db.query(`UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).run(nowIso, row.id);
          if (this.replicated) {
            const podId = (row.pod_id ?? this.podId) as PodId | undefined;
            if (!this.isRevokedReplicated(row.id)) {
              this.replicated.set(`${REPLICATED_REVOKED_PREFIX}${row.id}`, { id: row.id, revokedAt: nowIso, ...(podId ? { podId } : {}) });
            }
            this.ackRevocation(row.id, podId);
          }
          continue;
        }
        // A remote computer asked to sign out this old pairing while we were offline: daemon must rotate `ownerToken`.
        if (this.isRevokedReplicated(row.id)) {
          this.pendingLegacyRotation = true;
          continue;
        }
      } else if (this.isRevokedReplicated(row.id)) {
        this.applyReplicatedRevocation(row.id);
        continue;
      }
      if (!this.replicated) continue;
      const existing = this.replicated.get<Record<string, unknown> | null>(`${REPLICATED_DEVICE_PREFIX}${row.id}`, null);
      const podId = row.pod_id ?? this.podId;
      const needsPublish =
        !existing ||
        (podId && existing.podId !== podId) ||
        existing.name !== row.name ||
        (row.client_id && existing.clientId !== row.client_id) ||
        (row.client_proof_hash && existing.clientProofHash !== row.client_proof_hash);
      if (needsPublish) {
        this.syncReplicatedDevice({
          id: row.id,
          name: row.name,
          kind: row.kind,
          ...(row.legacy_full_access === 0 ? { tokenHash: row.token_hash } : {}),
          ...(podId ? { podId } : {}),
          ...(row.client_id ? { clientId: row.client_id } : {}),
          ...(row.client_proof_hash ? { clientProofHash: row.client_proof_hash } : {}),
          createdAt: row.created_at,
          ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
          ...(row.legacy_full_access === 1 ? { legacyFullAccess: true as const } : {}),
        });
      }
    }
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

  /** Read-only check: true iff `rawTicket` matches an unused, uncancelled, unexpired ticket compatible with `requestedKind`. */
  hasPendingValidTicket(rawTicket: string, requestedKind?: PairTicketKind, nowMs = this.now()): boolean {
    const trimmed = rawTicket.trim();
    if (!trimmed) return false;
    const row = this.db
      .query(
        `SELECT kind, expires_at, used_at, cancelled_at
         FROM pairing_tickets WHERE token_hash = ?`,
      )
      .get(sha256Hex(trimmed)) as
      | {
          kind: PairTicketKind;
          expires_at: string;
          used_at: string | null;
          cancelled_at: string | null;
        }
      | null;
    if (!row || row.used_at || row.cancelled_at) return false;
    if (Date.parse(row.expires_at) <= nowMs) return false;
    if (requestedKind === "computer" && row.kind === "phone") return false;
    return true;
  }

  exchangeTicket(
    rawTicket: string,
    deviceName: string,
    requestedKind?: PairTicketKind,
    nowMs = this.now(),
    clientId?: string,
    clientProof?: string,
  ): PairingExchangeOutcome {
    const trimmedTicket = rawTicket.trim();
    if (!trimmedTicket) {
      return { ok: false, code: "invalid", status: 401, error: "This pairing code is not valid. Make a new one on your computer." };
    }
    const cleanName = sanitizeDeviceName(deviceName, requestedKind === "computer" ? "Computer" : "Phone");
    const cleanClientId = clientId?.trim().slice(0, 120) || null;
    const cleanProofHash = clientProof?.trim() ? hashPhoneProof(clientProof) : null;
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
      if (cleanClientId && this.hasOtherLocalActiveClientId(cleanClientId)) {
        return { ok: false, code: "conflict", status: 409, error: "Another paired device on this computer already uses this device id." };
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
          `INSERT INTO paired_devices (id, name, kind, token_hash, created_at, last_used_at, pod_id, client_id, client_proof_hash, name_custom, legacy_full_access)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0)`,
        )
        .run(deviceId, cleanName, row.kind, tokenHash, nowIso, nowIso, this.podId ?? null, cleanClientId, cleanProofHash);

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
        ...(this.podId ? { podId: this.podId } : {}),
        ...(cleanClientId ? { clientId: cleanClientId } : {}),
        ...(cleanProofHash ? { clientProofHash: cleanProofHash } : {}),
        createdAt: outcome.usedAt,
        lastUsedAt: outcome.usedAt,
      });
    }
    return outcome;
  }

  /** True when another active (unrevoked) local device on this computer already holds `clientId`. */
  private hasOtherLocalActiveClientId(clientId: string, excludeId?: string): boolean {
    const row = excludeId
      ? this.db
          .query(`SELECT 1 FROM paired_devices WHERE client_id = ? AND revoked_at IS NULL AND id != ? LIMIT 1`)
          .get(clientId, excludeId)
      : this.db
          .query(`SELECT 1 FROM paired_devices WHERE client_id = ? AND revoked_at IS NULL LIMIT 1`)
          .get(clientId);
    return row !== null;
  }

  verifyDeviceToken(token: string, nowMs = this.now()): { id: string; name: string; kind: PairTicketKind } | null {
    if (!token.startsWith(DEVICE_TOKEN_PREFIX)) return null;
    const hash = sha256Hex(token);

    const row = this.db
      .query(
        `SELECT id, name, kind, token_hash, pod_id, client_id, client_proof_hash, created_at, last_used_at, revoked_at, legacy_full_access
         FROM paired_devices WHERE token_hash = ? AND legacy_full_access = 0`,
      )
      .get(hash) as
      | {
          id: string;
          name: string;
          kind: PairTicketKind;
          token_hash: string;
          pod_id: string | null;
          client_id: string | null;
          client_proof_hash: string | null;
          created_at: string;
          last_used_at: string | null;
          revoked_at: string | null;
          legacy_full_access: number;
        }
      | null;

    if (row) {
      if (row.revoked_at || this.isRevokedReplicated(row.id)) return null;
      const lastMs = row.last_used_at ? Date.parse(row.last_used_at) : 0;
      if (!lastMs || nowMs - lastMs >= LAST_USED_THROTTLE_MS) {
        const nowIso = new Date(nowMs).toISOString();
        this.db.query(`UPDATE paired_devices SET last_used_at = ? WHERE id = ?`).run(nowIso, row.id);
        const lastRep = this.lastReplicatedTouch.get(row.id) ?? 0;
        if (nowMs - lastRep >= REPLICATED_LAST_USED_THROTTLE_MS) {
          this.lastReplicatedTouch.set(row.id, nowMs);
          const podId = row.pod_id ?? this.podId;
          this.syncReplicatedDevice({
            id: row.id,
            name: row.name,
            kind: row.kind,
            tokenHash: row.token_hash,
            ...(podId ? { podId } : {}),
            ...(row.client_id ? { clientId: row.client_id } : {}),
            ...(row.client_proof_hash ? { clientProofHash: row.client_proof_hash } : {}),
            createdAt: row.created_at,
            lastUsedAt: nowIso,
          });
        }
      }
      return { id: row.id, name: row.name, kind: row.kind };
    }

    // Fallback to per-device replicated records from paired solo-mesh computers (never raw tokens).
    for (const rec of this.readReplicatedDevices()) {
      if (rec.tokenHash && rec.tokenHash === hash && !rec.legacyFullAccess && !rec.revokedAt && !this.isRevokedReplicated(rec.id)) {
        return { id: rec.id, name: rec.name, kind: rec.kind };
      }
    }
    return null;
  }

  /**
   * True for a key that worked once and was signed out, here or on another of the person's computers.
   * A key this computer never knew (a phone it has not heard of yet, a fresh install) is not one: the
   * phone deletes what it holds only when it is told this.
   */
  wasSignedOut(token: string): boolean {
    const hash = sha256Hex(token);
    const rows = this.db
      .query(
        `SELECT id, revoked_at, legacy_full_access FROM paired_devices
         WHERE token_hash = ? OR (legacy_full_access = 1 AND owner_token_hash = ?)`,
      )
      .all(hash, hash) as { id: string; revoked_at: string | null; legacy_full_access: number }[];
    if (rows.some((row) => row.revoked_at || (row.legacy_full_access === 0 && this.isRevokedReplicated(row.id)))) return true;
    return this.readReplicatedDevices().some((rec) => rec.tokenHash === hash && (rec.revokedAt || this.isRevokedReplicated(rec.id)));
  }

  /**
   * Record a phone seen authenticating with the old full mesh/owner key (no per-device `hp_` token)
   * so Settings › Computers shows it marked "Old pairing: full access. Pair again."
   */
  recordLegacyFullAccessPhone(opts: { name?: string; clientId?: string; nowMs?: number } = {}): void {
    if (this.ownerTokenPinned) return;
    const nowMs = opts.nowMs ?? this.now();
    const cleanClientId = opts.clientId?.trim().slice(0, 120) || null;
    const cleanName = cleanDeviceName(opts.name);
    const id = cleanClientId
      ? `legacy_phone_${sha256Hex(`${this.podId ?? "local"}:${cleanClientId}`).slice(0, 16)}`
      : `legacy_phone_${this.podId ?? "local"}`;

    const existing = this.db
      .query(
        `SELECT id, name, kind, pod_id, client_id, name_custom, legacy_full_access, owner_token_hash, created_at, last_used_at, revoked_at
         FROM paired_devices WHERE id = ?`,
      )
      .get(id) as PairedDeviceRow | null;

    const ownerHash = this.currentOwnerTokenHash?.() ?? null;
    const nowIso = new Date(nowMs).toISOString();
    if (!existing) {
      const displayName = cleanName || "Phone (old pairing)";
      this.db
        .query(
          `INSERT INTO paired_devices (id, name, kind, token_hash, created_at, last_used_at, pod_id, client_id, name_custom, legacy_full_access, owner_token_hash)
           VALUES (?, ?, 'phone', ?, ?, ?, ?, ?, 0, 1, ?)`,
        )
        .run(id, displayName, `legacy:${id}`, nowIso, nowIso, this.podId ?? null, cleanClientId, ownerHash);
      this.lastReplicatedTouch.set(id, nowMs);
      this.syncReplicatedDevice({
        id,
        name: displayName,
        kind: "phone",
        ...(this.podId ? { podId: this.podId } : {}),
        ...(cleanClientId ? { clientId: cleanClientId } : {}),
        createdAt: nowIso,
        lastUsedAt: nowIso,
        legacyFullAccess: true,
      });
      return;
    }

    const lastMs = existing.last_used_at ? Date.parse(existing.last_used_at) : 0;
    const nextName = cleanName && !existing.name_custom ? cleanName : existing.name;
    const changedName = nextName !== existing.name;
    const changedClient = Boolean(cleanClientId && cleanClientId !== existing.client_id);
    const changedOwnerHash = Boolean(ownerHash && ownerHash !== existing.owner_token_hash);
    const revokingCleared = existing.revoked_at !== null;
    if (!revokingCleared && !changedName && !changedClient && !changedOwnerHash && lastMs && nowMs - lastMs < LAST_USED_THROTTLE_MS) {
      return;
    }

    this.db
      .query(
        `UPDATE paired_devices SET name = ?, client_id = COALESCE(?, client_id), last_used_at = ?, owner_token_hash = COALESCE(?, owner_token_hash), revoked_at = NULL WHERE id = ?`,
      )
      .run(nextName, cleanClientId, nowIso, ownerHash, id);

    const lastRep = this.lastReplicatedTouch.get(id) ?? 0;
    if (revokingCleared || changedName || changedClient || nowMs - lastRep >= REPLICATED_LAST_USED_THROTTLE_MS) {
      this.lastReplicatedTouch.set(id, nowMs);
      const podId = existing.pod_id ?? this.podId;
      this.syncReplicatedDevice({
        id,
        name: nextName,
        kind: "phone",
        ...(podId ? { podId } : {}),
        ...(cleanClientId ?? existing.client_id ? { clientId: (cleanClientId ?? existing.client_id)! } : {}),
        createdAt: existing.created_at,
        lastUsedAt: nowIso,
        legacyFullAccess: true,
      });
    }
  }

  /**
   * Rename a paired device (and optionally set its stable `clientId`/`clientProof` ONCE when called by
   * the device holding that key). Rejects mutating an existing `clientId`/`clientProof` or claiming a
   * `clientId` already held by another active device on this computer.
   */
  renameDevice(
    id: string,
    name: string,
    opts: { auto?: boolean; clientId?: string; clientProof?: string; isSelf?: boolean } = {},
  ): { updated: boolean; conflict?: string } {
    const cleanName = cleanDeviceName(name);
    if (!cleanName) return { updated: false };
    // Only the device holding this key may report its own `clientId` / `clientProof`.
    const cleanClientId = opts.isSelf ? (opts.clientId?.trim().slice(0, 120) || undefined) : undefined;
    const cleanProofHash = opts.isSelf && opts.clientProof?.trim() ? hashPhoneProof(opts.clientProof) : undefined;

    const row = this.db
      .query(
        `SELECT id, name, kind, token_hash, pod_id, client_id, client_proof_hash, name_custom, legacy_full_access, created_at, last_used_at, revoked_at
         FROM paired_devices WHERE id = ? AND revoked_at IS NULL`,
      )
      .get(id) as PairedDeviceRow | null;

    if (row) {
      if (cleanClientId !== undefined) {
        if (row.client_id !== null && row.client_id !== cleanClientId) {
          return { updated: false, conflict: "Device id is already set and cannot be changed." };
        }
        if (this.hasOtherLocalActiveClientId(cleanClientId, row.id)) {
          return { updated: false, conflict: "Another paired device on this computer already uses this device id." };
        }
      }
      if (cleanProofHash !== undefined && row.client_proof_hash !== null && row.client_proof_hash !== cleanProofHash) {
        return { updated: false, conflict: "Device proof is already set and cannot be changed." };
      }

      const nextName = opts.auto && row.name_custom === 1 ? row.name : cleanName;
      const nextCustom = opts.auto ? row.name_custom : 1;
      const nextClientId = row.client_id ?? cleanClientId ?? null;
      const nextProofHash = row.client_proof_hash ?? cleanProofHash ?? null;
      this.db
        .query(`UPDATE paired_devices SET name = ?, name_custom = ?, client_id = ?, client_proof_hash = ? WHERE id = ?`)
        .run(nextName, nextCustom, nextClientId, nextProofHash, id);
      const podId = row.pod_id ?? this.podId;
      this.syncReplicatedDevice({
        id: row.id,
        name: nextName,
        kind: row.kind,
        ...(row.legacy_full_access === 0 ? { tokenHash: row.token_hash } : {}),
        ...(podId ? { podId } : {}),
        ...(nextClientId ? { clientId: nextClientId } : {}),
        ...(nextProofHash ? { clientProofHash: nextProofHash } : {}),
        createdAt: row.created_at,
        ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
        ...(row.legacy_full_access === 1 ? { legacyFullAccess: true as const } : {}),
      });
      return { updated: true };
    }

    // Rename a replicated device record owned by another computer (name only; never mutate clientId/proof).
    if (this.replicated && !opts.auto) {
      const rec = this.replicated.get<ReplicatedDeviceRecord | null>(`${REPLICATED_DEVICE_PREFIX}${id}`, null);
      if (rec && !rec.revokedAt && !this.isRevokedReplicated(id)) {
        this.syncReplicatedDevice({
          id: rec.id,
          name: cleanName,
          kind: rec.kind,
          ...(rec.tokenHash ? { tokenHash: rec.tokenHash } : {}),
          ...(rec.podId ? { podId: rec.podId } : {}),
          ...(rec.clientId ? { clientId: rec.clientId } : {}),
          ...(rec.clientProofHash ? { clientProofHash: rec.clientProofHash } : {}),
          createdAt: rec.createdAt,
          ...(rec.lastUsedAt ? { lastUsedAt: rec.lastUsedAt } : {}),
          ...(rec.legacyFullAccess ? { legacyFullAccess: true as const } : {}),
        });
        return { updated: true };
      }
    }
    return { updated: false };
  }

  listDevices(): PairedDevice[] {
    const byId = new Map<string, PairedDevice>();
    const rows = this.db
      .query(
        `SELECT id, name, kind, pod_id, client_id, client_proof_hash, name_custom, legacy_full_access, owner_token_hash, created_at, last_used_at, revoked_at
         FROM paired_devices ORDER BY created_at DESC`,
      )
      .all() as PairedDeviceRow[];
    const revokedLocally = new Set<string>();
    for (const row of rows) {
      // A local old full-access pairing disappears only once `revoked_at` is set (after this computer's main key rotated).
      const isHidden = row.legacy_full_access === 1
        ? Boolean(row.revoked_at)
        : Boolean(row.revoked_at || this.isRevokedReplicated(row.id));
      if (isHidden) {
        revokedLocally.add(row.id);
        continue;
      }
      const podId = (row.pod_id ?? this.podId) as PodId | undefined;
      byId.set(row.id, {
        id: row.id,
        name: row.name,
        kind: row.kind,
        ...(podId ? { podId } : {}),
        ...(row.client_id ? { clientId: row.client_id } : {}),
        ...(row.client_proof_hash ? { clientProofHash: row.client_proof_hash } : {}),
        createdAt: row.created_at,
        ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
        ...(row.legacy_full_access === 1 ? { legacyFullAccess: true as const } : {}),
      });
    }
    for (const rec of this.readReplicatedDevices()) {
      if (rec.revokedAt || revokedLocally.has(rec.id) || byId.has(rec.id)) continue;
      // Replicated rows from other computers can NEVER fabricate a legacy full-access pairing for THIS computer.
      if (rec.legacyFullAccess && (!rec.podId || rec.podId === this.podId)) continue;
      const isRevoked = this.isRevokedReplicated(rec.id);
      if (isRevoked) {
        // Show a pending sign-out row only while waiting for another offline computer to confirm revocation.
        const ownedElsewhere = Boolean(rec.podId && rec.podId !== this.podId);
        if (!ownedElsewhere || this.isRevocationAcked(rec.id)) continue;
        byId.set(rec.id, {
          id: rec.id,
          name: rec.name,
          kind: rec.kind,
          podId: rec.podId as PodId,
          ...(rec.clientId ? { clientId: rec.clientId } : {}),
          ...(rec.clientProofHash ? { clientProofHash: rec.clientProofHash } : {}),
          createdAt: rec.createdAt,
          ...(rec.lastUsedAt ? { lastUsedAt: rec.lastUsedAt } : {}),
          ...(rec.legacyFullAccess ? { legacyFullAccess: true as const } : {}),
          pendingRemoval: true,
        });
        continue;
      }
      byId.set(rec.id, {
        id: rec.id,
        name: rec.name,
        kind: rec.kind,
        ...(rec.podId ? { podId: rec.podId as PodId } : {}),
        ...(rec.clientId ? { clientId: rec.clientId } : {}),
        ...(rec.clientProofHash ? { clientProofHash: rec.clientProofHash } : {}),
        createdAt: rec.createdAt,
        ...(rec.lastUsedAt ? { lastUsedAt: rec.lastUsedAt } : {}),
        ...(rec.legacyFullAccess ? { legacyFullAccess: true as const } : {}),
      });
    }
    return [...byId.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /** Inspect whether `id` is known, local or remote, and whether it is an old full-access pairing. */
  getDeviceMeta(id: string): DeviceMeta {
    const localRow = this.db
      .query(`SELECT id, pod_id, legacy_full_access FROM paired_devices WHERE id = ?`)
      .get(id) as { id: string; pod_id: string | null; legacy_full_access: number } | null;
    if (localRow) {
      return {
        found: true,
        local: true,
        podId: (localRow.pod_id ?? this.podId) as PodId | undefined,
        legacyFullAccess: localRow.legacy_full_access === 1,
      };
    }
    if (this.replicated) {
      const rep = this.replicated.get<ReplicatedDeviceRecord | null>(`${REPLICATED_DEVICE_PREFIX}${id}`, null);
      if (rep) {
        const podId = rep.podId as PodId | undefined;
        return {
          found: true,
          local: !podId || podId === this.podId,
          ...(podId ? { podId } : {}),
          legacyFullAccess: Boolean(rep.legacyFullAccess),
        };
      }
    }
    return { found: false, local: false, legacyFullAccess: false };
  }

  /** True when at least one active (unrevoked) legacy full-access pairing exists in this computer's own SQLite DB. */
  hasLocalUnrevokedLegacyDevice(): boolean {
    const row = this.db
      .query(`SELECT 1 FROM paired_devices WHERE legacy_full_access = 1 AND revoked_at IS NULL LIMIT 1`)
      .get();
    return row !== null;
  }

  /** True when `id` is an active local old full-access pairing on this computer (needs main-key rotation to sign out). */
  isLocalUnrevokedLegacyDevice(id: string): boolean {
    const row = this.db
      .query(`SELECT id FROM paired_devices WHERE id = ? AND legacy_full_access = 1 AND revoked_at IS NULL`)
      .get(id) as { id: string } | null;
    return row !== null;
  }

  /**
   * Mark every active local old full-access pairing on this computer as revoked and acked.
   * Called ONLY after this computer's main key (`ownerToken`) has been atomically rotated.
   */
  revokeAllLocalLegacyDevices(nowMs = this.now()): string[] {
    const nowIso = new Date(nowMs).toISOString();
    const rows = this.db
      .query(`SELECT id, pod_id FROM paired_devices WHERE legacy_full_access = 1 AND revoked_at IS NULL`)
      .all() as { id: string; pod_id: string | null }[];
    this.pendingLegacyRotation = false;
    const revokedIds: string[] = [];
    for (const row of rows) {
      this.db.query(`UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).run(nowIso, row.id);
      revokedIds.push(row.id);
      const podId = (row.pod_id ?? this.podId) as PodId | undefined;
      if (this.replicated) {
        if (!this.isRevokedReplicated(row.id)) {
          this.replicated.set(`${REPLICATED_REVOKED_PREFIX}${row.id}`, { id: row.id, revokedAt: nowIso, ...(podId ? { podId } : {}) });
        }
        this.ackRevocation(row.id, podId, nowMs);
      }
    }
    return revokedIds;
  }

  /** Mark every replicated old full-access pairing owned by `podId` as pending removal until that computer rotates its main key. */
  markRemoteLegacyPending(podId: PodId, nowMs = this.now()): string[] {
    if (!this.replicated) return [];
    const nowIso = new Date(nowMs).toISOString();
    const ids: string[] = [];
    for (const rec of this.readReplicatedDevices()) {
      if (!rec.legacyFullAccess || rec.podId !== podId || rec.revokedAt) continue;
      if (this.isRevocationAcked(rec.id)) continue;
      if (!this.isRevokedReplicated(rec.id)) {
        this.replicated.set(`${REPLICATED_REVOKED_PREFIX}${rec.id}`, { id: rec.id, revokedAt: nowIso, podId });
      }
      ids.push(rec.id);
    }
    return ids;
  }

  /**
   * Revoke a device locally (if it lives on this computer) and/or write the replicated revocation tombstone
   * so the owning computer revokes it immediately or as soon as it comes back online.
   */
  removeDevice(id: string, nowMs = this.now()): RemoveDeviceResult {
    const nowIso = new Date(nowMs).toISOString();
    const localRow = this.db
      .query(`SELECT id, pod_id, legacy_full_access, revoked_at FROM paired_devices WHERE id = ?`)
      .get(id) as { id: string; pod_id: string | null; legacy_full_access: number; revoked_at: string | null } | null;

    if (localRow) {
      const localRes = this.db
        .query(`UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`)
        .run(nowIso, id);
      const podId = (localRow.pod_id ?? this.podId) as PodId | undefined;
      if (this.replicated) {
        if (!this.isRevokedReplicated(id)) {
          this.replicated.set(`${REPLICATED_REVOKED_PREFIX}${id}`, { id, revokedAt: nowIso, ...(podId ? { podId } : {}) });
        }
        if (!this.isRevocationAcked(id)) {
          this.replicated.set(`${REPLICATED_REVOKED_ACK_PREFIX}${id}`, { id, revokedAt: nowIso, ...(podId ? { podId } : {}) });
        }
      }
      return {
        removed: localRes.changes > 0,
        local: true,
        ...(podId ? { podId } : {}),
        ...(localRow.legacy_full_access === 1 ? { legacyFullAccess: true } : {}),
      };
    }

    if (this.replicated) {
      const rep = this.replicated.get<ReplicatedDeviceRecord | null>(`${REPLICATED_DEVICE_PREFIX}${id}`, null);
      if (rep) {
        const podId = rep.podId as PodId | undefined;
        // A replicated legacy record claiming THIS computer (with no local SQLite row) is ignored and never treated as a removal.
        if (rep.legacyFullAccess && (!podId || podId === this.podId)) {
          return { removed: false, local: false, ...(podId ? { podId } : {}), legacyFullAccess: true };
        }
        const alreadyRevoked = this.isRevokedReplicated(id);
        if (!alreadyRevoked) {
          this.replicated.set(`${REPLICATED_REVOKED_PREFIX}${id}`, { id, revokedAt: nowIso, ...(podId ? { podId } : {}) });
        }
        // If no owning podId was recorded (legacy replicated entry), ack immediately so it doesn't stay pending forever.
        if (!podId || podId === this.podId) {
          if (!this.isRevocationAcked(id)) {
            this.replicated.set(`${REPLICATED_REVOKED_ACK_PREFIX}${id}`, { id, revokedAt: nowIso, ...(podId ? { podId } : {}) });
          }
          return {
            removed: !alreadyRevoked,
            local: true,
            ...(podId ? { podId } : {}),
            ...(rep.legacyFullAccess ? { legacyFullAccess: true } : {}),
          };
        }
        return {
          removed: !alreadyRevoked || !this.isRevocationAcked(id),
          local: false,
          podId,
          ...(rep.legacyFullAccess ? { legacyFullAccess: true } : {}),
        };
      }
    }

    return { removed: false, local: false };
  }

  /** Called when a remote computer confirms it applied `mesh.devices.remove`, or when this computer applies a replicated tombstone. */
  ackRevocation(id: string, podId?: PodId, nowMs = this.now()): void {
    if (!this.replicated || this.isRevocationAcked(id)) return;
    const nowIso = new Date(nowMs).toISOString();
    this.replicated.set(`${REPLICATED_REVOKED_ACK_PREFIX}${id}`, {
      id,
      revokedAt: nowIso,
      ...(podId ?? this.podId ? { podId: podId ?? this.podId } : {}),
    });
  }

  /** Apply a `mesh.revokedDevice.<id>` tombstone received via sync: revoke locally in SQLite and write the ack if we own it. */
  applyReplicatedRevocation(id: string, nowMs = this.now()): boolean {
    const nowIso = new Date(nowMs).toISOString();
    const localRow = this.db
      .query(`SELECT id, pod_id, revoked_at FROM paired_devices WHERE id = ?`)
      .get(id) as { id: string; pod_id: string | null; revoked_at: string | null } | null;
    const res = localRow && !localRow.revoked_at
      ? this.db.query(`UPDATE paired_devices SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).run(nowIso, id)
      : { changes: 0 };
    const tombstone = this.replicated?.get<ReplicatedRevocationRecord | null>(`${REPLICATED_REVOKED_PREFIX}${id}`, null);
    if (localRow || (tombstone?.podId && tombstone.podId === this.podId)) {
      this.ackRevocation(id, this.podId, nowMs);
    }
    return res.changes > 0;
  }

  private isRevokedReplicated(id: string): boolean {
    if (!this.replicated) return false;
    try {
      const raw = this.replicated.get<unknown>(`${REPLICATED_REVOKED_PREFIX}${id}`, null);
      return raw !== null && raw !== undefined;
    } catch {
      return false;
    }
  }

  private isRevocationAcked(id: string): boolean {
    if (!this.replicated) return false;
    try {
      const raw = this.replicated.get<unknown>(`${REPLICATED_REVOKED_ACK_PREFIX}${id}`, null);
      return raw !== null && raw !== undefined;
    } catch {
      return false;
    }
  }

  private readReplicatedDevices(): ReplicatedDeviceRecord[] {
    if (!this.replicated) return [];
    try {
      const entries = this.replicated.list(REPLICATED_DEVICE_PREFIX);
      const out: ReplicatedDeviceRecord[] = [];
      for (const value of Object.values(entries)) {
        if (
          value &&
          typeof value === "object" &&
          typeof (value as ReplicatedDeviceRecord).id === "string" &&
          typeof (value as ReplicatedDeviceRecord).name === "string" &&
          ((value as ReplicatedDeviceRecord).kind === "phone" || (value as ReplicatedDeviceRecord).kind === "computer")
        ) {
          out.push(value as ReplicatedDeviceRecord);
        }
      }
      return out;
    } catch {
      return [];
    }
  }

  private syncReplicatedDevice(record: ReplicatedDeviceRecord): void {
    if (!this.replicated) return;
    try {
      // Explicitly omit any raw token; keep only metadata (and existing SHA-256 hash for solo-mesh failover).
      const safe: ReplicatedDeviceRecord = {
        id: record.id,
        name: record.name,
        kind: record.kind,
        ...(record.tokenHash ? { tokenHash: record.tokenHash } : {}),
        ...(record.podId ? { podId: record.podId } : {}),
        ...(record.clientId ? { clientId: record.clientId } : {}),
        ...(record.clientProofHash ? { clientProofHash: record.clientProofHash } : {}),
        createdAt: record.createdAt,
        ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt } : {}),
        ...(record.legacyFullAccess ? { legacyFullAccess: true as const } : {}),
        ...(record.revokedAt ? { revokedAt: record.revokedAt } : {}),
      };
      this.replicated.set(`${REPLICATED_DEVICE_PREFIX}${record.id}`, safe);
    } catch {
      // Best-effort sync to replicated core settings; local SQLite remains authoritative
    }
  }
}

export interface PairingRateLimitOptions {
  /** Time window for counting wrong guesses (default 10 minutes). */
  windowMs?: number;
  /** Max wrong guesses per address before hard 429 lockout (default 5). */
  maxFailuresPerIp?: number;
  /** Max wrong guesses per ticket before hard 429 lockout (default 5). */
  maxFailuresPerTicket?: number;
  /** Initial progressive delay after the first wrong guess (default 250ms). */
  baseDelayMs?: number;
  /** Cap on progressive delay per wrong guess (default 4000ms). */
  maxDelayMs?: number;
  /** Clock provider for deterministic testing. */
  now?: () => number;
}

/**
 * Slows down and blocks wrong guesses against `POST /api/pair/exchange` per address and per ticket.
 * Never maintains a global cross-IP lockout so strangers cannot lock out the person.
 */
export class PairingRateLimiter {
  private readonly windowMs: number;
  private readonly maxFailuresPerIp: number;
  private readonly maxFailuresPerTicket: number;
  private readonly baseDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly now: () => number;
  private readonly byIp = new Map<string, number[]>();
  private readonly byTicket = new Map<string, number[]>();

  constructor(opts: PairingRateLimitOptions = {}) {
    this.windowMs = opts.windowMs ?? 10 * 60_000;
    this.maxFailuresPerIp = opts.maxFailuresPerIp ?? 5;
    this.maxFailuresPerTicket = opts.maxFailuresPerTicket ?? opts.maxFailuresPerIp ?? 5;
    this.baseDelayMs = opts.baseDelayMs ?? 250;
    this.maxDelayMs = opts.maxDelayMs ?? 4000;
    this.now = opts.now ?? (() => Date.now());
  }

  private prune(list: number[], nowMs: number): number[] {
    const cutoff = nowMs - this.windowMs;
    return list.filter((t) => t > cutoff);
  }

  /** Check whether wrong guesses for this address or ticket are currently blocked. */
  checkBlocked(ip: string, ticketKey?: string): { blocked: boolean; retryAfterSec: number } {
    const nowMs = this.now();
    const ipList = this.prune(this.byIp.get(ip) ?? [], nowMs);
    if (ipList.length === 0) this.byIp.delete(ip);
    else this.byIp.set(ip, ipList);

    if (ipList.length >= this.maxFailuresPerIp) {
      const oldest = ipList[0] ?? nowMs;
      return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)) };
    }
    if (ticketKey) {
      const ticketList = this.prune(this.byTicket.get(ticketKey) ?? [], nowMs);
      if (ticketList.length === 0) this.byTicket.delete(ticketKey);
      else this.byTicket.set(ticketKey, ticketList);
      if (ticketList.length >= this.maxFailuresPerTicket) {
        const oldest = ticketList[0] ?? nowMs;
        return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000)) };
      }
    }
    return { blocked: false, retryAfterSec: 0 };
  }

  /** Record a failed attempt per address and per ticket, returning progressive backoff delay. */
  recordFailure(ip: string, ticketKey?: string): { delayMs: number; failures: number; blocked: boolean; retryAfterSec: number } {
    const nowMs = this.now();
    const ipList = this.prune(this.byIp.get(ip) ?? [], nowMs);
    ipList.push(nowMs);
    this.byIp.set(ip, ipList);

    let ticketFailures = 0;
    let ticketOldest = nowMs;
    if (ticketKey) {
      const ticketList = this.prune(this.byTicket.get(ticketKey) ?? [], nowMs);
      ticketList.push(nowMs);
      this.byTicket.set(ticketKey, ticketList);
      ticketFailures = ticketList.length;
      ticketOldest = ticketList[0] ?? nowMs;
    }

    const failures = Math.max(ipList.length, ticketFailures);
    const delayMs = this.baseDelayMs > 0
      ? Math.min(this.maxDelayMs, this.baseDelayMs * 2 ** Math.max(0, failures - 1))
      : 0;
    const ipBlocked = ipList.length >= this.maxFailuresPerIp;
    const ticketBlocked = ticketKey !== undefined && ticketFailures >= this.maxFailuresPerTicket;
    const blocked = ipBlocked || ticketBlocked;
    const oldest = ipBlocked ? (ipList[0] ?? nowMs) : ticketOldest;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
    return { delayMs, failures, blocked, retryAfterSec };
  }

  /** Clear failed guesses for an address and ticket after a legitimate exchange. */
  recordSuccess(ip: string, ticketKey?: string): void {
    this.byIp.delete(ip);
    if (ticketKey) this.byTicket.delete(ticketKey);
  }
}
