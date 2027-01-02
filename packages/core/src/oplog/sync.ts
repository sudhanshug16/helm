import {
  DEFAULT_AGENT_SETTING_KEY,
  DEFAULT_MAIN_AGENT_ID,
  decodeHlc,
  encodeHlc,
  GENESIS_HASH,
  isTerminalRunStatus,
  newId,
  OpLogEntry,
  outranks,
  tickHlc,
  type AgentRunStatus,
  type Hlc,
  type HlcParts,
  type OpKind,
  type PodId,
  type SyncCursor,
} from "@helm/protocol";
import type { HelmDatabase } from "../db/database";
import { canonicalJson, sha256Hex } from "../util/canonical";
import type { Clock } from "../util/clock";
import { HelmError } from "../util/errors";

/**
 * Tables materialized from the op log, with their primary-key column.
 * Everything else (op_log, embeddings cache, event inbox, pods, leases,
 * local_meta) is per-pod state and never replicated.
 *
 * Never drop a table or a column that was here, also one that nothing uses any more: a pod refuses an op that names
 * something it does not know, and then every later op of the pod that wrote it. A new computer could not load the history.
 */
export const SYNCED_TABLES = {
  settings: "key",
  agent_roles: "id",
  tasks: "id",
  task_breadcrumbs: "id",
  task_messages: "id",
  threads: "id",
  thread_messages: "id",
  thread_links: "id",
  chat_uis: "id",
  agent_runs: "id",
  decisions: "id",
  allowances: "id",
  allowance_uses: "id",
  memory_episodes: "id",
  memory_facts: "id",
  working_memory_blocks: "id",
  boundary_proposals: "id",
  event_routing_rules: "id",
  connectors: "id",
  projects: "id",
  matters: "id",
  matter_events: "id",
  matter_event_links: "id",
  matter_associations: "id",
  matter_links: "id",
  skills: "id",
  user_habits: "id",
  triggers: "id",
  apps: "id",
  app_versions: "id",
  conflict_answers: "id",
  setup_items: "id",
} as const;
export type SyncedTable = keyof typeof SYNCED_TABLES;

/**
 * Agent-role reference columns. Helm is one agent (schema v14): whatever role id a
 * legacy pod's op carries, it projects onto the canonical Helm agent.
 */
const ROLE_REF_COLUMNS: Partial<Record<SyncedTable, readonly string[]>> = {
  threads: ["role_id"],
  agent_runs: ["agent_id"],
  tasks: ["assigned_role_id"],
  decisions: ["role_id"],
  allowances: ["role_id"],
  memory_episodes: ["role_id"],
  memory_facts: ["scope_role_id"],
  event_routing_rules: ["target_role_id"],
};
const HELM_ASSIGNEES = JSON.stringify([DEFAULT_MAIN_AGENT_ID]);

/** Rewrite legacy role references in a projected doc onto the canonical Helm agent. */
export function canonicalizeRoleRefs(table: SyncedTable, doc: Record<string, FieldValue>): Record<string, FieldValue> {
  const out = { ...doc };
  for (const col of ROLE_REF_COLUMNS[table] ?? []) {
    if (typeof out[col] === "string" && out[col] !== DEFAULT_MAIN_AGENT_ID) out[col] = DEFAULT_MAIN_AGENT_ID;
  }
  if (table === "tasks" && typeof out.assignee_role_ids_json === "string" && out.assignee_role_ids_json !== "[]") {
    out.assignee_role_ids_json = HELM_ASSIGNEES;
  }
  if (table === "working_memory_blocks" && out.scope === "role" && typeof out.scope_id === "string") out.scope_id = DEFAULT_MAIN_AGENT_ID;
  if (table === "settings" && out.key === DEFAULT_AGENT_SETTING_KEY && out.value_json !== null && out.value_json !== undefined) {
    out.value_json = JSON.stringify(DEFAULT_MAIN_AGENT_ID);
  }
  return out;
}

/**
 * Approval cards are gone. What they left in synced rows, here or in an op an older Helm still sends, is shown in
 * today's terms: a run waiting for one has failed, and a habit stored as an action rule reads as a sentence. This
 * changes only this pod's own row, never the op log, so pods do not send each other corrections.
 * Returns the columns to change.
 */
export function withoutApprovals(table: SyncedTable, doc: Record<string, FieldValue>): Record<string, FieldValue> {
  if (table === "agent_runs" && doc.status === "waiting_decision") {
    return {
      status: "failed",
      error: doc.error ?? APPROVALS_GONE,
      finished_at: doc.finished_at ?? doc.started_at ?? doc.created_at ?? null,
    };
  }
  if (table === "user_habits" && !String(doc.context_summary ?? "").trim()) {
    const text = actionRuleText(doc);
    if (text) return { context_summary: text };
  }
  return {};
}

export const APPROVALS_GONE = "approval cards were retired; ask again in chat";

const words = (s: string): string => s.replace(/[._-]+/g, " ").replace(/\s+/g, " ").trim();

function actionRuleText(habit: Record<string, FieldValue>): string {
  const key = String(habit.action_key ?? "").trim();
  const action = key === "context" ? "" : key === "*" ? "any action" : key.endsWith(".*") ? `${words(key.slice(0, -2))} actions` : words(key);
  if (!action) return "";
  const target = String(habit.target_pattern ?? "*").trim();
  const what = `${action}${target === "*" ? "" : ` on ${target}`}`;
  return habit.stance === "always_ask" ? `Always ask me in chat before ${what}.` : `You don't need to ask before ${what}.`;
}

type BeforeProjection = (table: SyncedTable, entityId: string) => void;
export type AfterProjection = (table: SyncedTable, entityId: string, doc: Record<string, FieldValue>, deleted: boolean) => void;

/**
 * When a run's field was written, and by which holder of the run. A later hold wins over any time, so what a pod still
 * writes after it lost the run changes nothing, in whatever order the ops arrive.
 * Stored like the plain HLC of other tables, with the hold added once the run has moved: `<hlc>@<epoch>@<pod>`.
 */
interface RunClock {
  hlc: string;
  epoch: number;
  podId: PodId;
}

const NOT_MOVED = "" as PodId; // only one pod ever has epoch 1
const runClockText = (c: RunClock): string => (c.epoch > 1 ? `${c.hlc}@${c.epoch}@${c.podId}` : c.hlc);
function parseRunClock(text: string): RunClock {
  const [hlc = "", epoch, podId] = text.split("@");
  return epoch ? { hlc, epoch: Number(epoch), podId: podId as PodId } : { hlc, epoch: 1, podId: NOT_MOVED };
}
function runClockOf(op: OpLogEntry, fields: Record<string, FieldValue>): RunClock {
  const epoch = Number(fields.epoch ?? 1);
  return { hlc: op.hlc, epoch, podId: epoch > 1 ? (fields.pod_id as PodId) : NOT_MOVED };
}
const laterRunWrite = (a: RunClock, b: RunClock): boolean => outranks(a, b) || (!outranks(b, a) && a.hlc > b.hlc);

/** Whether status `a` replaces status `b`: a cancellation always does, then the later hold, then an end over anything before it. */
function runStatusWins(a: { status: FieldValue; clock: RunClock }, b: { status: FieldValue; clock: RunClock }): boolean {
  const cancelled = Number(a.status === "cancelled") - Number(b.status === "cancelled");
  if (cancelled) return cancelled > 0;
  if (outranks(a.clock, b.clock) || outranks(b.clock, a.clock)) return outranks(a.clock, b.clock);
  const ended = Number(isTerminalRunStatus(a.status as AgentRunStatus)) - Number(isTerminalRunStatus(b.status as AgentRunStatus));
  return ended ? ended > 0 : a.clock.hlc > b.clock.hlc;
}

/** Fold an op about a run into `doc` and `clocks`. */
function mergeRun(op: OpLogEntry, fields: Record<string, FieldValue>, doc: Record<string, FieldValue>, clocks: Record<string, string>): void {
  const clock = runClockOf(op, fields);
  for (const [field, value] of Object.entries(fields)) {
    if (field === "id" || field === "status" || field === "finished_at") continue;
    if (clocks[field] && !laterRunWrite(clock, parseRunClock(clocks[field]))) continue;
    doc[field] = value;
    clocks[field] = runClockText(clock);
  }
  if (fields.status === undefined) return;
  if (clocks.status && !runStatusWins({ status: fields.status, clock }, { status: doc.status ?? null, clock: parseRunClock(clocks.status) })) return;
  // When it ended belongs to how it ended.
  doc.status = fields.status;
  doc.finished_at = fields.finished_at ?? null;
  clocks.status = clocks.finished_at = runClockText(clock);
}

/** Column values carried in op payloads: SQLite scalars only (JSON columns are pre-serialized text). */
export type FieldValue = string | number | null;
export type Fields = Record<string, FieldValue | boolean | undefined>;

export interface OpPayload {
  table: SyncedTable;
  fields: Record<string, FieldValue>;
}

export type { SyncCursor };

export interface ApplyResult {
  applied: number;
  duplicates: number;
  /** Valid legacy ops accepted into the hash chain to advance the cursor, without materializing (e.g. pre-0.2.28 cross-pod `run_pod.*`). */
  skipped?: number;
  rejected: { opId?: string; podId?: string; seq?: number; reason: string }[];
}

interface OpRow {
  seq: number;
  pod_id: string;
  pod_seq: number;
  hlc: string;
  op_id: string;
  kind: OpKind;
  entity_id: string;
  payload_json: string;
  prev_hash: string;
  hash: string;
}

interface StateRow {
  entity_id: string;
  tbl: string;
  doc_json: string;
  clocks_json: string;
  deleted_hlc: string | null;
  projected: number;
}

/** Rough JSON size of an op besides its payload: ids, HLC and two hashes. */
const OP_ENVELOPE_BYTES = 330;
export const SETTING_ENTITY_PREFIX = "setting:";
const IDENT = /^[a-z_][a-z0-9_]*$/;

/** Setting key prefixes that carry a pod's own facts: only `<podId>` may author `<prefix><podId>`. */
export const SELF_AUTHORED_SETTING_PREFIXES = ["run_pod.", "mesh.podFacts.", "run_hub_left."] as const;

export const settingEntityId = (key: string): string => `${SETTING_ENTITY_PREFIX}${key}`;

/** Canonical setting key targeted by a `settings` op (from `op.entityId`, valid for upserts, patches, and deletes). */
export function settingKeyOfOp(op: Pick<OpLogEntry, "entityId" | "payload">): string | undefined {
  if ((op.payload as { table?: unknown }).table !== "settings") return undefined;
  if (!op.entityId.startsWith(SETTING_ENTITY_PREFIX)) return undefined;
  const key = op.entityId.slice(SETTING_ENTITY_PREFIX.length);
  return key || undefined;
}

/** Returns the rightful owner pod id when `key` is a self-authored pod setting written by a different pod (`opPodId !== owner`). */
function foreignSelfAuthoredOwner(key: string, opPodId: string): string | undefined {
  for (const prefix of SELF_AUTHORED_SETTING_PREFIXES) {
    if (key.startsWith(prefix)) {
      const ownerPodId = key.slice(prefix.length);
      if (!ownerPodId || opPodId !== ownerPodId) return ownerPodId;
    }
  }
  return undefined;
}

/** `hash = sha256(prevHash + canonicalJSON(entry sans hash))` — see `OpLogEntry` in @helm/protocol. */
export function hashOpEntry(entry: Omit<OpLogEntry, "hash">): string {
  const { seq, podId, hlc, opId, kind, entityId, payload, prevHash } = entry;
  return sha256Hex(prevHash + canonicalJson({ seq, podId, hlc, opId, kind, entityId, payload, prevHash }));
}

const isSyncedTable = (t: unknown): t is SyncedTable =>
  typeof t === "string" && Object.prototype.hasOwnProperty.call(SYNCED_TABLES, t);

/**
 * The replication engine. Every mutation of a synced table is committed as a
 * hash-chained, HLC-stamped `OpLogEntry` and then applied by one deterministic
 * materializer — a last-writer-wins register per (entity, field) keyed by HLC
 * (for `agent_runs` by who holds the run first, see `RunClock`).
 * Local commits and remote ops take the identical path, so a single pod and a
 * Tailscale mesh of pods converge with the same code.
 */
export class OpLogEngine {
  private hlcState: HlcParts;
  private readonly columns = new Map<string, Set<string>>();
  private readonly listeners = new Set<(entry: OpLogEntry, origin: "local" | "remote") => void>();
  private afterProjection?: AfterProjection;

  constructor(
    private readonly db: HelmDatabase,
    readonly podId: PodId,
    private readonly clock: Clock,
  ) {
    const max = db.get<{ hlc: string | null }>("SELECT MAX(hlc) AS hlc FROM op_log");
    if (max?.hlc) {
      const parts = decodeHlc(max.hlc as Hlc);
      this.hlcState = { wallMs: parts.wallMs, counter: parts.counter, podId };
    } else {
      this.hlcState = { wallMs: 0, counter: 0, podId };
    }
  }

  /** Subscribe to every applied op (local commits and accepted remote ops). Returns an unsubscribe fn. */
  subscribe(fn: (entry: OpLogEntry, origin: "local" | "remote") => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /* ---------------------------------------------------------------------- */
  /* Local writes                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Append a local op and materialize it, atomically. `fields` are column
   * values for `table`; `undefined` values are dropped, booleans become 0/1.
   */
  commit(table: SyncedTable, entityId: string, kind: OpKind, fields: Fields = {}, opts: { seed?: boolean } = {}): OpLogEntry {
    if (!isSyncedTable(table)) throw new HelmError("internal", `not a synced table: ${String(table)}`);
    const clean = this.cleanFields(table, fields);
    return this.db.tx(() => {
      // Seed ops carry the minimum HLC: any real edit (here or on a peer) wins
      // over them, and identical seeds from independently booted pods converge.
      if (!opts.seed) this.hlcState = this.tick();
      const last = this.lastOf(this.podId);
      const unsigned: Omit<OpLogEntry, "hash"> = {
        seq: (last?.pod_seq ?? 0) + 1,
        podId: this.podId,
        hlc: opts.seed ? encodeHlc({ wallMs: 0, counter: 0, podId: this.podId }) : encodeHlc(this.hlcState),
        opId: newId("op"),
        kind,
        entityId,
        payload: { table, fields: clean },
        prevHash: last?.hash ?? GENESIS_HASH,
      };
      const entry: OpLogEntry = { ...unsigned, hash: hashOpEntry(unsigned) };
      this.insertOp(entry);
      const projected = this.materialize(entry);
      if (!projected) {
        throw new HelmError("internal", `could not materialize ${kind} on ${table}/${entityId}`);
      }
      this.emit(entry, "local");
      return entry;
    });
  }

  /** Every value a field was given, on any pod, by HLC. The last one is what the row has. */
  history(entityId: string, field: string): { value: FieldValue; kind: OpKind; seed: boolean }[] {
    return this.db
      .all<{ hlc: string; kind: OpKind; payload_json: string }>("SELECT hlc, kind, payload_json FROM op_log WHERE entity_id = ? ORDER BY hlc", entityId)
      .flatMap((r) => {
        const { fields } = JSON.parse(r.payload_json) as OpPayload;
        return Object.hasOwn(fields, field) ? [{ value: fields[field]!, kind: r.kind, seed: decodeHlc(r.hlc as Hlc).wallMs === 0 }] : [];
      });
  }

  /* ---------------------------------------------------------------------- */
  /* Sync                                                                   */
  /* ---------------------------------------------------------------------- */

  /** Highest contiguous `pod_seq` held for every pod this pod knows about. */
  getCursor(): SyncCursor {
    // Skip-scan over the UNIQUE(pod_id, pod_seq) index: one seek per pod instead of reading every op.
    const rows = this.db.all<{ pod_id: string; s: number }>(
      `WITH RECURSIVE known(pod_id) AS (
         SELECT MIN(pod_id) FROM op_log
         UNION ALL
         SELECT (SELECT MIN(o.pod_id) FROM op_log o WHERE o.pod_id > known.pod_id) FROM known WHERE known.pod_id IS NOT NULL
       )
       SELECT pod_id, (SELECT MAX(o.pod_seq) FROM op_log o WHERE o.pod_id = known.pod_id) AS s
       FROM known WHERE pod_id IS NOT NULL ORDER BY pod_id`,
    );
    return Object.fromEntries(rows.map((r) => [r.pod_id, r.s]));
  }

  /**
   * Every op (from any pod, including relayed ones) the peer with `cursor`
   * has not seen, in local arrival order — which preserves each pod's chain
   * order, so truncating at `limit` never creates gaps.
   */
  exportOpsSince(cursor: SyncCursor = {}, limit = 10_000): OpLogEntry[] {
    return this.readOpsSince(cursor, limit, Infinity).ops;
  }

  /** `full`: stopped at `limit` or `maxBytes`, so more ops may follow. Always returns at least one op if any is missing. */
  private readOpsSince(cursor: SyncCursor, limit: number, maxBytes: number): { ops: OpLogEntry[]; full: boolean } {
    const ops: OpLogEntry[] = [];
    const from = this.firstMissingRow(cursor);
    if (from === undefined) return { ops, full: false };
    const { filter, params } = cursorFilter(cursor);
    const max = Math.max(1, limit);
    let bytes = 0;
    let full = false;
    this.db.scan<OpRow>(
      `SELECT * FROM op_log WHERE seq >= ? ${filter ? `AND ${filter}` : ""} ORDER BY seq LIMIT ?`,
      [from, ...params, max],
      (row) => {
        bytes += Buffer.byteLength(row.payload_json) + OP_ENVELOPE_BYTES;
        if (ops.length && bytes > maxBytes) {
          full = true;
          return false;
        }
        ops.push(rowToEntry(row));
        return true;
      },
    );
    return { ops, full: full || ops.length >= max };
  }

  /** How many ops `exportOpsSince(cursor)` would return without a limit (the backfill denominator). */
  countOpsSince(cursor: SyncCursor = {}): number {
    let total = 0;
    for (const podId of Object.keys(this.getCursor())) {
      total +=
        this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM op_log WHERE pod_id = ? AND pod_seq > ?", podId, cursorSeq(cursor, podId))?.n ?? 0;
    }
    return total;
  }

  /**
   * Local arrival position of the first op `cursor` is missing, or undefined when it is up to date.
   * Peers poll every few seconds and are almost always up to date, so this must stay index-only.
   */
  private firstMissingRow(cursor: SyncCursor): number | undefined {
    let first: number | undefined;
    for (const podId of Object.keys(this.getCursor())) {
      // Each pod's ops arrive in chain order, so its lowest missing pod_seq is also its earliest row.
      const row = this.db.get<{ seq: number }>(
        "SELECT seq FROM op_log WHERE pod_id = ? AND pod_seq > ? ORDER BY pod_seq LIMIT 1",
        podId,
        cursorSeq(cursor, podId),
      );
      if (row && (first === undefined || row.seq < first)) first = row.seq;
    }
    return first;
  }

  /**
   * Walks the ops `cursor` is missing in local arrival order, up to `limit`, giving `visit` the entity each one touched.
   * `visit` returns false to leave that op, and all after it, for the next page. `cursor` covers what was walked.
   */
  walkSince(cursor: SyncCursor, limit: number, visit: (entityId: string) => boolean): { cursor: SyncCursor; more: boolean } {
    const walked = { ...cursor };
    const from = this.firstMissingRow(cursor);
    if (from === undefined) return { cursor: walked, more: false };
    const { filter, params } = cursorFilter(cursor);
    let count = 0;
    let more = false;
    this.db.scan<{ pod_id: string; pod_seq: number; entity_id: string }>(
      `SELECT pod_id, pod_seq, entity_id FROM op_log WHERE seq >= ? ${filter ? `AND ${filter}` : ""} ORDER BY seq LIMIT ?`,
      [from, ...params, limit + 1],
      (row) => {
        more = count === limit || !visit(row.entity_id);
        if (more) return false;
        walked[row.pod_id] = row.pod_seq;
        count++;
        return true;
      },
    );
    return { cursor: walked, more };
  }

  /**
   * One page of a chunked export: the ops plus `totalAvailable` (everything
   * the cursor is missing, so the puller knows its denominator from page 1)
   * and `remaining` (what is left after this page). A page also ends at about
   * `maxBytes`, so only `more` says whether it is the last one, not its length.
   */
  exportPage(cursor: SyncCursor = {}, limit = 500, maxBytes = Infinity): { ops: OpLogEntry[]; totalAvailable: number; remaining: number; more: boolean } {
    return this.db.tx(() => {
      const { ops, full } = this.readOpsSince(cursor, limit, maxBytes);
      const totalAvailable = full ? this.countOpsSince(cursor) : ops.length;
      const remaining = Math.max(0, totalAvailable - ops.length);
      return { ops, totalAvailable, remaining, more: remaining > 0 };
    });
  }

  /**
   * Apply ops received from a peer. Idempotent (dedup by `opId`); each pod's
   * chain is verified (contiguous seq, `prevHash` link, recomputed hash)
   * before anything is applied; the local HLC is merged with every accepted
   * op. Rejected ops are reported, never partially applied.
   */
  applyRemoteOps(ops: readonly unknown[], beforeProjection?: BeforeProjection): ApplyResult {
    const result: ApplyResult = { applied: 0, duplicates: 0, rejected: [] };
    const parsed: OpLogEntry[] = [];
    for (const raw of ops) {
      const p = OpLogEntry.safeParse(raw);
      if (p.success) parsed.push(p.data);
      else result.rejected.push({ opId: (raw as { opId?: string })?.opId, reason: `invalid entry: ${p.error.message}` });
    }
    parsed.sort((a, b) => (a.podId < b.podId ? -1 : a.podId > b.podId ? 1 : a.seq - b.seq));

    this.db.tx(() => {
      const brokenPods = new Set<string>();
      for (const op of parsed) {
        const reject = (reason: string) => {
          result.rejected.push({ opId: op.opId, podId: op.podId, seq: op.seq, reason });
        };
        const existing = this.db.get<{ hash: string }>("SELECT hash FROM op_log WHERE op_id = ?", op.opId);
        if (existing) {
          if (existing.hash === op.hash) result.duplicates++;
          else reject("opId already present with a different hash");
          continue;
        }
        if (brokenPods.has(op.podId)) {
          reject("earlier op from this pod was rejected");
          continue;
        }
        const last = this.lastOf(op.podId);
        const expectedSeq = (last?.pod_seq ?? 0) + 1;
        let reason: string | undefined;
        if (op.seq < expectedSeq) reason = `fork: pod ${op.podId} already has seq ${op.seq} with a different op`;
        else if (op.seq > expectedSeq) reason = `gap: expected seq ${expectedSeq}, got ${op.seq}`;
        else if (op.prevHash !== (last?.hash ?? GENESIS_HASH)) reason = "chain break: prevHash does not match";
        else if (hashOpEntry(op) !== op.hash) reason = "hash mismatch";
        else if (decodeHlc(op.hlc).podId !== op.podId) reason = "HLC pod id does not match op pod id";
        else reason = this.validatePayload(op);
        if (reason) {
          brokenPods.add(op.podId);
          reject(reason);
          continue;
        }
        this.hlcState = this.tick(decodeHlc(op.hlc));
        this.insertOp(op);
        const canonicalSettingKey = settingKeyOfOp(op);
        if (canonicalSettingKey && foreignSelfAuthoredOwner(canonicalSettingKey, op.podId) !== undefined) {
          // Legacy 0.2.26/0.2.27 logs may contain a cross-pod `run_pod.*` / `mesh.podFacts.*` / `run_hub_left.*` upsert.
          // Keep the op in `op_log` so the pod's hash chain and sync cursor advance past it without ever materializing it.
          result.skipped = (result.skipped ?? 0) + 1;
          continue;
        }
        beforeProjection?.((op.payload as unknown as OpPayload).table, op.entityId);
        this.materialize(op);
        result.applied++;
        this.emit(op, "remote");
      }
      if (result.applied > 0) this.reprojectPending(beforeProjection);
    });
    return result;
  }

  /** Recompute every chain. Returns the first broken link per pod, if any. */
  verifyChain(podId?: string): { ok: boolean; broken: { podId: string; seq: number; reason: string }[] } {
    const broken: { podId: string; seq: number; reason: string }[] = [];
    const pods = podId
      ? [podId]
      : this.db.all<{ pod_id: string }>("SELECT DISTINCT pod_id FROM op_log").map((r) => r.pod_id);
    for (const pod of pods) {
      let prev = GENESIS_HASH;
      let expected = 1;
      for (const row of this.db.all<OpRow>("SELECT * FROM op_log WHERE pod_id = ? ORDER BY pod_seq", pod)) {
        const e = rowToEntry(row);
        const reason =
          e.seq !== expected
            ? "gap"
            : e.prevHash !== prev
              ? "prevHash mismatch"
              : hashOpEntry(e) !== e.hash
                ? "hash mismatch"
                : undefined;
        if (reason) {
          broken.push({ podId: pod, seq: e.seq, reason });
          break;
        }
        prev = e.hash;
        expected++;
      }
    }
    return { ok: broken.length === 0, broken };
  }

  /** Whether the local log has no ops, without counting them. */
  isEmpty(): boolean {
    return this.db.get("SELECT 1 FROM op_log LIMIT 1") === undefined;
  }

  /** Number of ops in the local log. */
  count(): number {
    return this.db.get<{ n: number }>("SELECT COUNT(*) AS n FROM op_log")?.n ?? 0;
  }

  /* ---------------------------------------------------------------------- */
  /* Materializer                                                           */
  /* ---------------------------------------------------------------------- */

  /**
   * Fold one op into the entity's LWW state and project the result into the
   * domain table. Returns whether the projection succeeded (a remote op can
   * arrive before an entity it references; it is retried by `reprojectPending`).
   */
  private materialize(op: OpLogEntry): boolean {
    const payload = op.payload as unknown as OpPayload;
    const table = payload.table;
    const state = this.db.get<StateRow>("SELECT * FROM sync_entity_state WHERE entity_id = ?", op.entityId);
    const doc: Record<string, FieldValue> = state ? JSON.parse(state.doc_json) : {};
    const clocks: Record<string, string> = state ? JSON.parse(state.clocks_json) : {};
    let deletedHlc = state?.deleted_hlc ?? null;
    const pk = SYNCED_TABLES[table];

    if (op.kind === "delete") {
      if (!deletedHlc || op.hlc > deletedHlc) deletedHlc = op.hlc;
    } else if (table === "agent_runs") {
      mergeRun(op, payload.fields, doc, clocks);
    } else {
      for (const [field, value] of Object.entries(payload.fields)) {
        if (field === pk) continue;
        const prev = clocks[field];
        if (!prev || op.hlc > prev) {
          doc[field] = value;
          clocks[field] = op.hlc;
        }
      }
    }
    doc[pk] = pkValue(table, op.entityId);

    const projected = this.project(table, op.entityId, doc, clocks, deletedHlc);
    this.db.run(
      `INSERT INTO sync_entity_state (entity_id, tbl, doc_json, clocks_json, deleted_hlc, projected)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(entity_id) DO UPDATE SET doc_json = excluded.doc_json, clocks_json = excluded.clocks_json,
         deleted_hlc = excluded.deleted_hlc, projected = excluded.projected`,
      op.entityId,
      table,
      JSON.stringify(doc),
      JSON.stringify(clocks),
      deletedHlc,
      projected ? 1 : 0,
    );
    return projected;
  }

  private project(
    table: SyncedTable,
    entityId: string,
    doc: Record<string, FieldValue>,
    clocks: Record<string, string>,
    deletedHlc: string | null,
  ): boolean {
    const pk = SYNCED_TABLES[table];
    let maxClock = "";
    for (const c of Object.values(clocks)) if (c > maxClock) maxClock = c;
    try {
      // Legacy multi-role pods may still replicate their other agents: Helm is the only one.
      if (table === "agent_roles" && entityId !== DEFAULT_MAIN_AGENT_ID) return true;
      if (deletedHlc && deletedHlc > maxClock) {
        this.db.run(`DELETE FROM ${table} WHERE ${pk} = ?`, pkValue(table, entityId));
        this.afterProjection?.(table, entityId, doc, true);
        return true;
      }
      doc = canonicalizeRoleRefs(table, doc);
      doc = { ...doc, ...withoutApprovals(table, doc) };
      if (table === "agent_runs") {
        // Run and dependency ops can arrive through different pod chains.
        if (!this.db.get("SELECT 1 FROM agent_roles WHERE id = ?", doc.agent_id ?? null) ||
            !this.db.get("SELECT 1 FROM threads WHERE id = ?", doc.thread_id ?? null) ||
            (doc.task_id && !this.db.get("SELECT 1 FROM tasks WHERE id = ?", doc.task_id))) return false;
      }
      const known = this.columnsOf(table);
      // Derive message origin pod locally from the op's HLC instead of putting `pod_id` in the op
      // payload, so peers still on schema v17 accept message ops without rejecting an unknown column.
      if ((table === "thread_messages" || table === "task_messages") && known.has("pod_id") && !doc.pod_id) {
        const originHlc = clocks.created_at ?? clocks.content ?? Object.values(clocks)[0];
        if (originHlc) {
          try {
            doc = { ...doc, pod_id: decodeHlc(originHlc as Hlc).podId };
          } catch {
            // Ignore malformed HLCs in test fixtures.
          }
        }
      }
      const cols = Object.keys(doc).filter((c) => known.has(c));
      const values = cols.map((c) => doc[c] ?? null);
      const updates = cols.filter((c) => c !== pk).map((c) => `${c} = excluded.${c}`);
      const sql =
        `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")}) ` +
        (updates.length ? `ON CONFLICT(${pk}) DO UPDATE SET ${updates.join(", ")}` : `ON CONFLICT(${pk}) DO NOTHING`);
      this.db.run(sql, ...values);
      this.afterProjection?.(table, entityId, doc, false);
      return true;
    } catch {
      // NOT NULL / FK not yet satisfiable (partial or out-of-order remote state).
      return false;
    }
  }

  /** Subscribe to every local and remote projection into SQLite (used by pod-local derived indexes). */
  setAfterProjection(fn: AfterProjection | undefined): void {
    this.afterProjection = fn;
  }

  /** Retry projections that failed because a dependency had not arrived yet. */
  private reprojectPending(beforeProjection?: BeforeProjection): void {
    for (let pass = 0; pass < 8; pass++) {
      const pending = this.db.all<StateRow>("SELECT * FROM sync_entity_state WHERE projected = 0");
      if (pending.length === 0) return;
      let progress = false;
      for (const s of pending) {
        if (!isSyncedTable(s.tbl)) continue;
        beforeProjection?.(s.tbl, s.entity_id);
        const ok = this.project(s.tbl, s.entity_id, JSON.parse(s.doc_json), JSON.parse(s.clocks_json), s.deleted_hlc);
        if (ok) {
          this.db.run("UPDATE sync_entity_state SET projected = 1 WHERE entity_id = ?", s.entity_id);
          progress = true;
        }
      }
      if (!progress) return;
    }
  }

  /* ---------------------------------------------------------------------- */
  /* Helpers                                                                */
  /* ---------------------------------------------------------------------- */

  private validatePayload(op: OpLogEntry): string | undefined {
    const payload = op.payload as { table?: unknown; fields?: unknown };
    if (!isSyncedTable(payload.table)) return `unknown table: ${String(payload.table)}`;
    if (typeof payload.fields !== "object" || payload.fields === null || Array.isArray(payload.fields)) {
      return "payload.fields must be an object";
    }
    const known = this.columnsOf(payload.table);
    for (const [k, v] of Object.entries(payload.fields)) {
      if (!IDENT.test(k) || !known.has(k)) return `unknown column ${payload.table}.${k}`;
      if (v !== null && typeof v !== "string" && typeof v !== "number") return `non-scalar value for ${k}`;
    }
    const state = this.db.get<{ tbl: string }>("SELECT tbl FROM sync_entity_state WHERE entity_id = ?", op.entityId);
    if (state && state.tbl !== payload.table) return `entity ${op.entityId} belongs to ${state.tbl}`;
    if (payload.table === "settings") {
      const canonicalKey = settingKeyOfOp(op);
      if (!canonicalKey) return `settings entityId must start with ${SETTING_ENTITY_PREFIX} and name a non-empty key`;
      const fields = payload.fields as Record<string, unknown>;
      if (fields.key !== undefined && fields.key !== canonicalKey) {
        return `settings fields.key (${String(fields.key)}) does not match entityId key (${canonicalKey})`;
      }
      if (op.kind === "upsert" && fields.key !== canonicalKey) {
        return `settings upsert must include matching fields.key (${canonicalKey})`;
      }
      const foreignOwner = foreignSelfAuthoredOwner(canonicalKey, op.podId);
      if (foreignOwner !== undefined && op.kind === "delete") {
        return `setting ${canonicalKey} may only be deleted by pod ${foreignOwner || "(unknown)"}`;
      }
    }
    return undefined;
  }

  private cleanFields(table: SyncedTable, fields: Fields): Record<string, FieldValue> {
    const known = this.columnsOf(table);
    const out: Record<string, FieldValue> = {};
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      if (!known.has(k)) throw new HelmError("internal", `unknown column ${table}.${k}`);
      out[k] = typeof v === "boolean" ? (v ? 1 : 0) : v;
    }
    return out;
  }

  private columnsOf(table: SyncedTable): Set<string> {
    let cols = this.columns.get(table);
    if (!cols) {
      cols = new Set(this.db.all<{ name: string }>(`PRAGMA table_info(${table})`).map((c) => c.name));
      this.columns.set(table, cols);
    }
    return cols;
  }

  /**
   * `tickHlc`, plus overflow handling: more than 65,536 events within one
   * millisecond (bulk imports) roll into the next millisecond instead of
   * exceeding the 4-hex-digit counter.
   */
  private tick(remote?: HlcParts): HlcParts {
    const next = tickHlc(this.hlcState, this.clock().getTime(), remote);
    return next.counter > 0xffff ? { wallMs: next.wallMs + 1, counter: 0, podId: this.podId } : next;
  }

  private lastOf(podId: string): { pod_seq: number; hash: string } | undefined {
    return this.db.get<{ pod_seq: number; hash: string }>(
      "SELECT pod_seq, hash FROM op_log WHERE pod_id = ? ORDER BY pod_seq DESC LIMIT 1",
      podId,
    );
  }

  private insertOp(e: OpLogEntry): void {
    this.db.run(
      `INSERT INTO op_log (pod_id, pod_seq, hlc, op_id, kind, entity_id, payload_json, prev_hash, hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      e.podId,
      e.seq,
      e.hlc,
      e.opId,
      e.kind,
      e.entityId,
      canonicalJson(e.payload),
      e.prevHash,
      e.hash,
      this.clock().toISOString(),
    );
  }

  private emit(entry: OpLogEntry, origin: "local" | "remote"): void {
    for (const fn of this.listeners) {
      try {
        fn(entry, origin);
      } catch {
        // listeners must not break replication
      }
    }
  }
}

/** The usable sequence for a pod in a peer-supplied cursor; anything unknown or malformed means "has nothing". */
function cursorSeq(cursor: SyncCursor, podId: string): number {
  const s = Object.hasOwn(cursor, podId) ? cursor[podId] : undefined;
  return s !== undefined && Number.isSafeInteger(s) && s > 0 ? s : 0;
}

function cursorFilter(cursor: SyncCursor): { filter: string; params: (string | number)[] } {
  const known = Object.entries(cursor).filter(([, s]) => Number.isSafeInteger(s) && s > 0);
  return {
    filter: known.length ? `CASE pod_id ${known.map(() => "WHEN ? THEN pod_seq > ?").join(" ")} ELSE 1 END` : "",
    params: known.flatMap(([pod, s]) => [pod, s]),
  };
}

function pkValue(table: SyncedTable, entityId: string): string {
  if (table === "settings") {
    return entityId.startsWith(SETTING_ENTITY_PREFIX) ? entityId.slice(SETTING_ENTITY_PREFIX.length) : entityId;
  }
  return entityId;
}

function rowToEntry(row: OpRow): OpLogEntry {
  return {
    seq: row.pod_seq,
    podId: row.pod_id as PodId,
    hlc: row.hlc as Hlc,
    opId: row.op_id as OpLogEntry["opId"],
    kind: row.kind,
    entityId: row.entity_id,
    payload: JSON.parse(row.payload_json),
    prevHash: row.prev_hash,
    hash: row.hash,
  };
}
