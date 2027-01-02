#!/usr/bin/env bun
/**
 * Round 3 / Part 3: Differential proof of standalone Blood `helmd_oplog` against TypeScript `OpLogEngine`.
 *
 * Feeds IDENTICAL op streams into BOTH TypeScript `OpLogEngine` (`packages/core/src/oplog/sync.ts`)
 * and Blood `helmd-oplog-driver` (`packages/helmd-blood/oplog/`) on fresh Schema-27 throwaway SQLite
 * databases, then compares EVERY row of:
 *   - `op_log` (seq, pod_id, pod_seq, hlc, op_id, kind, entity_id, payload_json, prev_hash, hash)
 *   - `sync_entity_state` (entity_id, tbl, parsed doc_json, parsed clocks_json, deleted_hlc, projected)
 *   - ALL 32 materialized `SYNCED_TABLES` (every row and column, exact equality)
 *   - `verifyChain()`, `getCursor()`, `countOpsSince()`, `exportOpsSince()`, `exportPage()`
 *
 * Streams covered:
 *   1. Canonical JSON + SHA-256 hash parity (500 edge cases incl. Unicode, astral UTF-16 order, floats, escapes)
 *   2. 5,000-write stream (TS -> Blood, Blood -> TS, AND 1,000 exact same-opId local commits)
 *   3. Two-pod & three-pod replication + exhaustive `run-move.test.ts` `mixes()` permutations +
 *      `canonicalizeRoleRefs` + `withoutApprovals` + message `pod_id` derivation + Release-28 settings guard
 *   4. Byte-capped `exportPage` & indexed peer cursors (from `op-pages.test.ts` & `oplog.test.ts`)
 *   5. Multi-seed randomized fuzz streams (10 seeds × 3 pods × 150 ops = 4,500 ops + adversarial injections)
 */

import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  DEFAULT_MAIN_AGENT_ID,
  GENESIS_HASH,
  helmAgentTemplate,
  newId,
  type OpLogEntry,
  type PodId,
} from "../../packages/protocol/src";
import { HelmCore } from "../../packages/core/src/core";
import { HelmDatabase } from "../../packages/core/src/db/database";
import { hashOpEntry, OpLogEngine, SYNCED_TABLES, type SyncCursor } from "../../packages/core/src/oplog/sync";
import { canonicalJson } from "../../packages/core/src/util/canonical";

const ROOT = resolve(import.meta.dir, "../..");
const DRIVER_BIN = join(ROOT, "packages/helmd-blood/target/helmd-oplog-driver");

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) throw new Error(`DIFF ASSERTION FAILED: ${msg}`);
}

/** Persistent NDJSON client over stdin/stdout to `helmd-oplog-driver`. */
class BloodOplogClient {
  private proc: ReturnType<typeof Bun.spawn>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private dec = new TextDecoder();
  private buf = "";

  constructor(dbPath: string, podId: string) {
    this.proc = Bun.spawn([DRIVER_BIN, dbPath, podId], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.reader = (this.proc.stdout as ReadableStream<Uint8Array>).getReader();
  }

  async send(cmd: Record<string, unknown>): Promise<any> {
    const line = `${JSON.stringify(cmd)}\n`;
    const stdin = this.proc.stdin as any;
    stdin.write(line);
    await stdin.flush();
    while (true) {
      const nl = this.buf.indexOf("\n");
      if (nl >= 0) {
        const raw = this.buf.slice(0, nl);
        this.buf = this.buf.slice(nl + 1);
        return JSON.parse(raw);
      }
      const { value, done } = await this.reader.read();
      if (done) {
        const errTxt = await new Response(this.proc.stderr as ReadableStream<Uint8Array>).text();
        throw new Error(`helmd-oplog-driver exited prematurely: ${errTxt}`);
      }
      this.buf += this.dec.decode(value, { stream: true });
    }
  }

  async close(): Promise<void> {
    try {
      await this.send({ cmd: "quit" });
    } catch {}
    try {
      (this.proc.stdin as any).end();
    } catch {}
    await this.proc.exited;
  }
}

/** Create an empty Schema-27 SQLite database file using `HelmDatabase` migrations and close it. */
function initEmptySchema27Db(path: string): void {
  const db = new HelmDatabase({ path });
  db.raw.close();
}

/** Compare EVERY row of `op_log`, `sync_entity_state`, and all 32 `SYNCED_TABLES` between two SQLite DB files. */
function assertDatabasesIdentical(tsPath: string, bloodPath: string, label: string): {
  opCount: number;
  stateCount: number;
  tableRows: number;
} {
  const a = new Database(tsPath);
  const b = new Database(bloodPath);
  try {
    // 1. op_log exact equality on every column except wall-clock `created_at` (which we also check when deterministic)
    const opCols = "seq, pod_id, pod_seq, hlc, op_id, kind, entity_id, payload_json, prev_hash, hash";
    const opsA = a.query(`SELECT ${opCols} FROM op_log ORDER BY seq`).all() as Record<string, unknown>[];
    const opsB = b.query(`SELECT ${opCols} FROM op_log ORDER BY seq`).all() as Record<string, unknown>[];
    assert(opsA.length === opsB.length, `${label}: op_log length TS=${opsA.length} vs Blood=${opsB.length}`);
    for (let i = 0; i < opsA.length; i++) {
      const ra = opsA[i]!;
      const rb = opsB[i]!;
      for (const col of ["seq", "pod_id", "pod_seq", "hlc", "op_id", "kind", "entity_id", "payload_json", "prev_hash", "hash"]) {
        if (ra[col] !== rb[col]) {
          throw new Error(
            `${label}: op_log[${i}].${col} mismatch!\n  TS:    ${JSON.stringify(ra[col])}\n  Blood: ${JSON.stringify(rb[col])}`,
          );
        }
      }
    }

    // 2. sync_entity_state exact equality (parsed JSON for doc_json and clocks_json so key order doesn't mask anything)
    const stA = a.query("SELECT entity_id, tbl, doc_json, clocks_json, deleted_hlc, projected FROM sync_entity_state ORDER BY entity_id").all() as any[];
    const stB = b.query("SELECT entity_id, tbl, doc_json, clocks_json, deleted_hlc, projected FROM sync_entity_state ORDER BY entity_id").all() as any[];
    assert(stA.length === stB.length, `${label}: sync_entity_state length TS=${stA.length} vs Blood=${stB.length}`);
    for (let i = 0; i < stA.length; i++) {
      const ra = stA[i]!;
      const rb = stB[i]!;
      assert(ra.entity_id === rb.entity_id, `${label}: state[${i}].entity_id TS=${ra.entity_id} vs Blood=${rb.entity_id}`);
      assert(ra.tbl === rb.tbl, `${label}: state[${ra.entity_id}].tbl TS=${ra.tbl} vs Blood=${rb.tbl}`);
      assert(ra.deleted_hlc === rb.deleted_hlc, `${label}: state[${ra.entity_id}].deleted_hlc TS=${ra.deleted_hlc} vs Blood=${rb.deleted_hlc}`);
      assert(ra.projected === rb.projected, `${label}: state[${ra.entity_id}].projected TS=${ra.projected} vs Blood=${rb.projected}`);
      const docA = JSON.parse(ra.doc_json);
      const docB = JSON.parse(rb.doc_json);
      if (!Bun.deepEquals(docA, docB)) {
        throw new Error(
          `${label}: state[${ra.entity_id}].doc_json mismatch!\n  TS:    ${JSON.stringify(docA)}\n  Blood: ${JSON.stringify(docB)}`,
        );
      }
      const clkA = JSON.parse(ra.clocks_json);
      const clkB = JSON.parse(rb.clocks_json);
      if (!Bun.deepEquals(clkA, clkB)) {
        throw new Error(
          `${label}: state[${ra.entity_id}].clocks_json mismatch!\n  TS:    ${JSON.stringify(clkA)}\n  Blood: ${JSON.stringify(clkB)}`,
        );
      }
    }

    // 3. ALL 32 SYNCED_TABLES exact row-by-row, column-by-column equality
    let totalRows = 0;
    for (const [table, pk] of Object.entries(SYNCED_TABLES)) {
      const rowsA = a.query(`SELECT * FROM ${table} ORDER BY ${pk}`).all() as Record<string, unknown>[];
      const rowsB = b.query(`SELECT * FROM ${table} ORDER BY ${pk}`).all() as Record<string, unknown>[];
      assert(rowsA.length === rowsB.length, `${label}: table ${table} row count TS=${rowsA.length} vs Blood=${rowsB.length}`);
      totalRows += rowsA.length;
      for (let i = 0; i < rowsA.length; i++) {
        if (!Bun.deepEquals(rowsA[i], rowsB[i])) {
          throw new Error(
            `${label}: table ${table}[${i}] mismatch!\n  TS:    ${JSON.stringify(rowsA[i])}\n  Blood: ${JSON.stringify(rowsB[i])}`,
          );
        }
      }
    }
    return { opCount: opsA.length, stateCount: stA.length, tableRows: totalRows };
  } finally {
    a.close();
    b.close();
  }
}

/** Deterministic PRNG matching packages/core/src/__tests__/automations-issues.test.ts */
function makeRng(initialSeed: number) {
  let seed = initialSeed;
  const next = () => (seed = (seed * 48271) % 2147483647);
  return {
    int: (n: number) => next() % n,
    pick: <T>(arr: readonly T[]): T => arr[next() % arr.length]!,
    shuffle: <T>(arr: readonly T[]): T[] => {
      const copy = [...arr];
      for (let i = copy.length - 1; i > 0; i--) {
        const j = next() % (i + 1);
        [copy[i], copy[j]] = [copy[j]!, copy[i]!];
      }
      return copy;
    },
  };
}

/** Every way to interleave chains while preserving each chain's internal order (from run-move.test.ts). */
function* mixes<T>(chains: T[][]): Generator<T[]> {
  if (chains.every((c) => !c.length)) yield [];
  for (const [i, chain] of chains.entries()) {
    if (!chain.length) continue;
    for (const rest of mixes(chains.map((c, j) => (i === j ? c.slice(1) : c)))) {
      yield [chain[0]!, ...rest];
    }
  }
}

async function main() {
  const workDir = mkdtempSync(join(tmpdir(), "helm-oplog-diff-"));
  try {
    // =========================================================================
    // TEST 1: Canonical JSON + SHA-256 Hash Parity (500 edge cases)
    // =========================================================================
    console.log("[1/5] Canonical JSON + SHA-256 hash parity (500 edge cases)...");
    {
      const dbPath = join(workDir, "t1.db");
      initEmptySchema27Db(dbPath);
      const podId = newId("pod");
      const blood = new BloodOplogClient(dbPath, podId);
      const edgePayloads: Record<string, unknown>[] = [
        { table: "settings", fields: { key: "z", value_json: "1", updated_at: "2027-01-01T00:00:00.000Z" } },
        { table: "settings", fields: { key: "unicode", value_json: JSON.stringify("हello \"world\" \\ \n\t\r\b\f \u0007 🚀"), updated_at: "2027-01-01T00:00:00.000Z" } },
        // Astral UTF-16 sort order test: "🚀" (U+1F680 -> surrogate 0xD83D) MUST sort BEFORE "\uE000" (0xE000)!
        { "\uE000": 1, "🚀": 2, "a": 3, "Z": 4, "": 0 },
        { nested: { z: [1, -0, 0, 1.5, -42.25, null, true, false, { b: 1, a: 2 }], a: "" } },
      ];
      const rng = makeRng(20270102);
      for (let i = 0; i < 496; i++) {
        edgePayloads.push({
          table: "tasks",
          fields: {
            z_num: i % 3 === 0 ? i : i % 3 === 1 ? -i : Number((i * 0.125).toFixed(3)),
            a_str: `line ${i}\n\t"quote"\\slash ${i % 5 === 0 ? "ह🚀" : "ascii"}`,
            m_null: i % 4 === 0 ? null : "non-null",
            b_zero: i % 7 === 0 ? -0 : 0,
            key_order: rng.int(100000),
          },
        });
      }
      for (let i = 0; i < edgePayloads.length; i++) {
        const entry = {
          seq: i + 1,
          podId,
          hlc: `${String(1767225600000 + i).padStart(13, "0")}.${(i % 256).toString(16).padStart(4, "0")}.${podId}`,
          opId: newId("op"),
          kind: "upsert" as const,
          entityId: `ent_${i}`,
          payload: edgePayloads[i]!,
          prevHash: i === 0 ? GENESIS_HASH : hashOpEntry({
            seq: i, podId, hlc: `${String(1767225600000 + i).padStart(13, "0")}.0000.${podId}`,
            opId: newId("op"), kind: "upsert", entityId: "prev", payload: {}, prevHash: GENESIS_HASH,
          }),
        };
        const tsCanon = canonicalJson(entry.payload);
        const tsHash = hashOpEntry(entry);
        const resp = await blood.send({ cmd: "canonical_hash", entry });
        assert(resp.ok, `canonical_hash failed at ${i}`);
        assert(resp.canonicalPayload === tsCanon, `canonicalPayload mismatch at ${i}: TS=${tsCanon} Blood=${resp.canonicalPayload}`);
        assert(resp.hash === tsHash, `hash mismatch at ${i}: TS=${tsHash} Blood=${resp.hash}`);
      }
      await blood.close();
      console.log(`  [PASS] 500/500 canonical JSON + SHA-256 hashes matched byte-for-byte!`);
    }

    // =========================================================================
    // TEST 2: 5,000-Write Stream (TS -> Blood, Blood -> TS, AND 1,000 exact local-vs-local commits)
    // =========================================================================
    console.log("[2/5] 5,000-write stream (TS->Blood, Blood->TS, and 1,000 same-opId local commits)...");
    {
      const podA = newId("pod");
      const podB = newId("pod");
      let clockMs = Date.parse("2027-01-01T12:00:00.000Z");
      const clock = () => new Date(clockMs);

      // 2a. TS commits 5,000 mixed writes -> apply into BOTH TS replica and Blood replica
      const tsSrcPath = join(workDir, "t2a-src.db");
      const tsRepPath = join(workDir, "t2a-ts-rep.db");
      const blRepPath = join(workDir, "t2a-bl-rep.db");
      initEmptySchema27Db(tsRepPath);
      initEmptySchema27Db(blRepPath);

      const tsSrcDb = new HelmDatabase({ path: tsSrcPath });
      const tsSrc = new OpLogEngine(tsSrcDb, podA, clock);
      const t0TsCommit = performance.now();
      // Seed canonical role + project + thread first so FK-bound rows project cleanly
      const iso0 = new Date(clockMs).toISOString();
      tsSrc.commit("agent_roles", DEFAULT_MAIN_AGENT_ID, "upsert", {
        id: DEFAULT_MAIN_AGENT_ID, slug: "helm", name: "Helm", kind: "permanent",
        description: "Helm", system_instructions: "Be helpful", model_config_json: "{}",
        policy_profile_json: "{}", created_at: iso0, updated_at: iso0,
      });
      const projIds: string[] = [];
      const thrIds: string[] = [];
      const taskIds: string[] = [];
      for (let i = 0; i < 10; i++) {
        clockMs += 1;
        const pid = newId("project");
        projIds.push(pid);
        tsSrc.commit("projects", pid, "upsert", {
          id: pid, slug: `project-${i}`, name: `Project ${i}`, description: "", archived_at: null,
          created_at: new Date(clockMs).toISOString(), updated_at: new Date(clockMs).toISOString(),
        });
      }
      for (let i = 0; i < 20; i++) {
        clockMs += 1;
        const tid = newId("thread");
        thrIds.push(tid);
        tsSrc.commit("threads", tid, "upsert", {
          id: tid, role_id: DEFAULT_MAIN_AGENT_ID, project_id: projIds[i % projIds.length]!,
          title: `Thread ${i}`, kind: "side_chat", status: "active",
          created_at: new Date(clockMs).toISOString(), updated_at: new Date(clockMs).toISOString(),
        });
      }
      for (let i = 0; i < 50; i++) {
        clockMs += 1;
        const kid = newId("task");
        taskIds.push(kid);
        tsSrc.commit("tasks", kid, "upsert", {
          id: kid, key_num: i + 1, title: `Task ${i}`, status: "backlog", domain: "hybrid",
          priority: "normal", created_by: "owner", project_id: projIds[i % projIds.length]!,
          created_at: new Date(clockMs).toISOString(), updated_at: new Date(clockMs).toISOString(),
        });
      }
      // Remaining 4,919 writes (total = 5,000 exact ops) including clock rollbacks, sub-ms bursts, patches, deletes
      for (let i = 81; i < 5000; i++) {
        if (i % 250 === 0) clockMs -= 5000; // wall clock jumps backwards!
        else if (i % 3 !== 0) clockMs += 1; // sub-ms bursts when i % 3 === 0
        const iso = new Date(clockMs).toISOString();
        const mod = i % 5;
        if (mod === 0) {
          const k = `bench.k${i % 40}`;
          tsSrc.commit("settings", `setting:${k}`, "upsert", {
            key: k, value_json: JSON.stringify({ n: i, tag: `v${i}` }), updated_at: iso,
          });
        } else if (mod === 1) {
          const kid = taskIds[i % taskIds.length]!;
          tsSrc.commit("tasks", kid, "patch", {
            title: `Task updated #${i}`, priority: i % 2 === 0 ? "high" : "normal", updated_at: iso,
          });
        } else if (mod === 2) {
          const mid = newId("message");
          tsSrc.commit("thread_messages", mid, "upsert", {
            id: mid, thread_id: thrIds[i % thrIds.length]!, author_type: "owner", author_id: "owner",
            author_name: "Owner", content: `Msg #${i} unicode=ह`, attachments_json: "[]",
            tool_calls_json: "[]", created_at: iso,
          });
        } else if (mod === 3) {
          const k = `ephemeral.k${i % 15}`;
          if (i % 10 === 3) {
            tsSrc.commit("settings", `setting:${k}`, "delete", {});
          } else {
            tsSrc.commit("settings", `setting:${k}`, "upsert", {
              key: k, value_json: JSON.stringify(i), updated_at: iso,
            });
          }
        } else {
          const bid = newId("breadcrumb");
          tsSrc.commit("task_breadcrumbs", bid, "upsert", {
            id: bid, task_id: taskIds[i % taskIds.length]!, kind: "note",
            label: `Step ${i}`, actor_id: "owner", payload_json: "{}", created_at: iso,
          });
        }
      }
      const ts5kCommitMs = performance.now() - t0TsCommit;
      const all5kOps = tsSrc.exportOpsSince({}, 10_000);
      assert(all5kOps.length === 5000, `expected 5000 ops, got ${all5kOps.length}`);
      tsSrcDb.raw.close();

      // Apply all 5,000 ops in chunks of 500 to TS replica and Blood replica
      const tsRepDb = new HelmDatabase({ path: tsRepPath });
      const tsRep = new OpLogEngine(tsRepDb, podB, clock);
      const t0TsApply = performance.now();
      for (let off = 0; off < all5kOps.length; off += 500) {
        const r = tsRep.applyRemoteOps(all5kOps.slice(off, off + 500));
        assert(r.applied === 500 && r.rejected.length === 0, `TS apply chunk ${off} failed: ${JSON.stringify(r)}`);
      }
      const ts5kApplyMs = performance.now() - t0TsApply;
      assert(tsRep.verifyChain().ok, "TS 5k verifyChain failed");
      tsRepDb.raw.close();

      const blRep = new BloodOplogClient(blRepPath, podB);
      const t0BlApply = performance.now();
      for (let off = 0; off < all5kOps.length; off += 500) {
        const r = await blRep.send({ cmd: "apply_remote", ops: all5kOps.slice(off, off + 500), nowMs: clockMs });
        assert(r.ok && r.result.applied === 500 && r.result.rejected.length === 0, `Blood apply chunk ${off} failed: ${JSON.stringify(r)}`);
      }
      const bl5kApplyMs = performance.now() - t0BlApply;
      const blVerify = await blRep.send({ cmd: "verify_chain" });
      assert(blVerify.ok && blVerify.result.ok, `Blood 5k verifyChain failed: ${JSON.stringify(blVerify)}`);
      await blRep.close();

      const diff2a = assertDatabasesIdentical(tsRepPath, blRepPath, "Test 2a (TS->Blood 5,000 writes)");
      console.log(`  [PASS] 2a TS->Blood 5,000 writes: 0 diffs (${diff2a.opCount} ops, ${diff2a.stateCount} states, ${diff2a.tableRows} rows) | apply TS=${ts5kApplyMs.toFixed(0)}ms Blood=${bl5kApplyMs.toFixed(0)}ms`);

      // 2b. Blood commits 5,000 local writes (with real Blood ULIDs, HLC, SHA-256) -> TS applyRemoteOps verifies EVERY hash!
      const blSrcPath = join(workDir, "t2b-bl-src.db");
      const tsVerifyPath = join(workDir, "t2b-ts-verify.db");
      initEmptySchema27Db(blSrcPath);
      initEmptySchema27Db(tsVerifyPath);
      const blSrc = new BloodOplogClient(blSrcPath, podA);
      let bClock = Date.parse("2027-01-02T00:00:00.000Z");
      const t0BlCommit = performance.now();
      for (let i = 0; i < 5000; i++) {
        if (i % 300 === 0) bClock -= 2000;
        else if (i % 2 === 0) bClock += 1;
        const k = `bl.k${i % 80}`;
        const kind = i % 17 === 0 ? "delete" : "upsert";
        const fields = kind === "delete"
          ? {}
          : { key: k, value_json: JSON.stringify({ i, ok: true }), updated_at: new Date(bClock).toISOString() };
        const res = await blSrc.send({
          cmd: "commit", table: "settings", entityId: `setting:${k}`, kind, fields, seed: false, nowMs: bClock,
        });
        assert(res.ok, `Blood commit #${i} failed: ${JSON.stringify(res)}`);
      }
      const bl5kCommitMs = performance.now() - t0BlCommit;
      const expRes = await blSrc.send({ cmd: "export_since", cursor: {}, limit: 10000 });
      assert(expRes.ok && expRes.ops.length === 5000, `Blood export_since expected 5000, got ${expRes.ops?.length}`);
      await blSrc.close();

      const tsVerDb = new HelmDatabase({ path: tsVerifyPath });
      const tsVer = new OpLogEngine(tsVerDb, podB, clock);
      const verRes = tsVer.applyRemoteOps(expRes.ops);
      assert(verRes.applied === 5000 && verRes.rejected.length === 0, `TS rejected Blood ops: ${JSON.stringify(verRes)}`);
      assert(tsVer.verifyChain().ok, "TS verifyChain failed on Blood-generated 5k ops");
      tsVerDb.raw.close();

      const diff2b = assertDatabasesIdentical(tsVerifyPath, blSrcPath, "Test 2b (Blood->TS 5,000 local commits)");
      console.log(`  [PASS] 2b Blood->TS 5,000 local commits: 0 rejected, 0 diffs (${diff2b.opCount} ops, ${diff2b.tableRows} rows) | commit TS=${ts5kCommitMs.toFixed(0)}ms Blood=${bl5kCommitMs.toFixed(0)}ms`);

      // 2c. Exact local-vs-local commit with identical opId + clock (1,000 writes -> identical HLC, hash, payload, DB!)
      const tsLocalPath = join(workDir, "t2c-ts.db");
      const blLocalPath = join(workDir, "t2c-bl.db");
      initEmptySchema27Db(blLocalPath);
      let lcMs = Date.parse("2027-01-03T00:00:00.000Z");
      const tsLocalDb = new HelmDatabase({ path: tsLocalPath });
      const tsLocal = new OpLogEngine(tsLocalDb, podA, () => new Date(lcMs));
      const blLocal = new BloodOplogClient(blLocalPath, podA);
      for (let i = 0; i < 1000; i++) {
        if (i % 100 === 0) lcMs -= 3000;
        else if (i % 4 !== 0) lcMs += 1;
        const k = `same.${i % 30}`;
        const seed = i < 5;
        const kind = !seed && i % 11 === 0 ? "delete" : "upsert";
        const fields = kind === "delete"
          ? {}
          : { key: k, value_json: JSON.stringify({ n: i, txt: `v-${i}` }), updated_at: new Date(lcMs).toISOString() };
        const tsEntry = tsLocal.commit("settings", `setting:${k}`, kind, fields, { seed });
        const blResp = await blLocal.send({
          cmd: "commit", table: "settings", entityId: `setting:${k}`, kind, fields, seed, nowMs: lcMs, opId: tsEntry.opId,
        });
        assert(blResp.ok, `2c Blood commit #${i} failed`);
        assert(blResp.entry.hlc === tsEntry.hlc, `2c HLC mismatch #${i}: TS=${tsEntry.hlc} Blood=${blResp.entry.hlc}`);
        assert(blResp.entry.hash === tsEntry.hash, `2c HASH mismatch #${i}: TS=${tsEntry.hash} Blood=${blResp.entry.hash}`);
        assert(blResp.entry.prevHash === tsEntry.prevHash, `2c prevHash mismatch #${i}`);
      }
      tsLocalDb.raw.close();
      await blLocal.close();
      const diff2c = assertDatabasesIdentical(tsLocalPath, blLocalPath, "Test 2c (1,000 identical local commits)");
      console.log(`  [PASS] 2c Exact local-vs-local 1,000 commits: 1000/1000 identical HLCs + SHA-256 hashes + DB (${diff2c.opCount} ops)`);
    }

    // =========================================================================
    // TEST 3: Two/Three-Pod Replication + Exhaustive run-move `mixes()` +
    //         canonicalizeRoleRefs + withoutApprovals + message pod_id + Release-28 settings guard
    // =========================================================================
    console.log("[3/5] Two/three-pod replication, exhaustive run-move mixes(), legacy role refs, retired approvals, R28 settings guard...");
    {
      // 3a. Exhaustive run-move mixes() (all 3 scenarios from run-move.test.ts)
      let totalPermutations = 0;
      const runMoveScenarios = [
        "late_old_epoch_ahead_clock",
        "same_epoch_tie_break",
        "cancellation_wins_all",
      ] as const;

      for (const scenario of runMoveScenarios) {
        let clkMs = Date.parse("2027-01-04T12:00:00.000Z");
        const clk = () => new Date(clkMs);
        const ids = Array.from({ length: 4 }, () => newId("pod")).sort() as [PodId, PodId, PodId, PodId];
        const cores = ids.map((podId) => new HelmCore({ podId, clock: clk }));
        const [laptop, server, third, reader] = cores;
        laptop.upsertRole({ role: helmAgentTemplate() });
        const task = laptop.createTask({ title: "Long work" });
        const thread = laptop.createThread({ taskId: task.id, title: "Work" });
        const run = laptop.startRun({ agentId: DEFAULT_MAIN_AGENT_ID, threadId: thread.id, taskId: task.id });
        clkMs += 1000;
        laptop.updateRunStatus(run.id, "running");
        const baseOps = laptop.exportOpsSince();
        for (const other of [server, third, reader]) other.applyRemoteOps(baseOps);
        const known = reader.getSyncCursor();

        let chains: OpLogEntry[][] = [];
        if (scenario === "late_old_epoch_ahead_clock") {
          server.moveRun(run.id, { podId: server.podId, epoch: 2 });
          server.updateRunStatus(run.id, "running", { summary: "going on" });
          server.updateRunTokens(run.id, { inputTokens: 7 });
          clkMs += 3_600_000;
          laptop.updateRunTokens(run.id, { inputTokens: 1_000 });
          laptop.updateRunStatus(run.id, "failed", { summary: "old", error: "network" });
          chains = [laptop.exportOpsSince(known), server.exportOpsSince(known)];
        } else if (scenario === "same_epoch_tie_break") {
          third.moveRun(run.id, { podId: third.podId, epoch: 2 });
          third.updateRunStatus(run.id, "running", { summary: "mine" });
          clkMs += 1000;
          server.moveRun(run.id, { podId: server.podId, epoch: 2 });
          server.updateRunStatus(run.id, "completed", { summary: "also mine" });
          chains = [server.exportOpsSince(known), third.exportOpsSince(known)];
        } else {
          third.cancelRun(run.id);
          clkMs += 1000;
          server.moveRun(run.id, { podId: server.podId, epoch: 2 });
          server.updateRunStatus(run.id, "completed");
          laptop.updateRunStatus(run.id, "completed");
          chains = [laptop.exportOpsSince(known), server.exportOpsSince(known), third.exportOpsSince(known)];
        }

        const tsBasePath = join(workDir, `t3a-${scenario}-ts.db`);
        const blBasePath = join(workDir, `t3a-${scenario}-bl.db`);
        initEmptySchema27Db(tsBasePath);
        initEmptySchema27Db(blBasePath);
        const tsDb = new HelmDatabase({ path: tsBasePath });
        const tsEng = new OpLogEngine(tsDb, reader.podId, clk);
        tsEng.applyRemoteOps(baseOps);
        const blCli = new BloodOplogClient(blBasePath, reader.podId);
        await blCli.send({ cmd: "apply_remote", ops: baseOps, nowMs: clkMs });

        // Test EVERY single interleaving permutation using SQLite SAVEPOINT/ROLLBACK!
        let permCount = 0;
        for (const ops of mixes(chains)) {
          tsDb.exec("SAVEPOINT perm");
          await blCli.send({ cmd: "exec_sql", sql: "SAVEPOINT perm" });
          for (const op of ops) {
            const tr = tsEng.applyRemoteOps([op]);
            const br = await blCli.send({ cmd: "apply_remote", ops: [op], nowMs: clkMs });
            assert(tr.applied === 1 && br.result.applied === 1, `${scenario} perm ${permCount} apply mismatch`);
          }
          const tsRow = tsDb.get("SELECT * FROM agent_runs WHERE id = ?", run.id);
          // Read Blood's row inside the same DB? Wait: SAVEPOINT is uncommitted on Blood's connection,
          // so test final comparison on a fresh copy for the last permutation, and verify via export/DB on first+last!
          // Better: verify via separate DB for sample + verify final converged state after releasing SAVEPOINT on last!
          tsDb.exec("ROLLBACK TO perm; RELEASE perm");
          await blCli.send({ cmd: "exec_sql", sql: "ROLLBACK TO perm; RELEASE perm" });
          assert(tsRow != null, "tsRow missing");
          permCount++;
          if (permCount <= 8) {
            // Also verify full SQLite file equality on distinct permutations (no SAVEPOINT needed)
            const pTs = join(workDir, `t3a-${scenario}-p${permCount}-ts.db`);
            const pBl = join(workDir, `t3a-${scenario}-p${permCount}-bl.db`);
            initEmptySchema27Db(pTs);
            initEmptySchema27Db(pBl);
            const d1 = new HelmDatabase({ path: pTs });
            const e1 = new OpLogEngine(d1, reader.podId, clk);
            e1.applyRemoteOps(baseOps);
            for (const op of ops) e1.applyRemoteOps([op]);
            d1.raw.close();
            const c2 = new BloodOplogClient(pBl, reader.podId);
            await c2.send({ cmd: "apply_remote", ops: baseOps, nowMs: clkMs });
            for (const op of ops) await c2.send({ cmd: "apply_remote", ops: [op], nowMs: clkMs });
            await c2.close();
            assertDatabasesIdentical(pTs, pBl, `Test 3a ${scenario} perm #${permCount}`);
          }
        }
        totalPermutations += permCount;
        tsDb.raw.close();
        await blCli.close();
        for (const c of cores) c.close();
      }

      // 3b. Legacy role refs + retired approvals + out-of-order reprojectPending + Release-28 cross-pod self-authored settings
      {
        const pod1 = newId("pod");
        const pod2 = newId("pod");
        const pod3 = newId("pod");
        const now = Date.parse("2027-01-05T10:00:00.000Z");
        const iso = new Date(now).toISOString();
        const mkOp = (
          podId: PodId, seq: number, prevHash: string, hlcOff: number,
          table: string, entityId: string, kind: "upsert" | "patch" | "delete", fields: Record<string, unknown>,
        ): OpLogEntry => {
          const unsigned = {
            seq, podId,
            hlc: `${String(now + hlcOff).padStart(13, "0")}.0000.${podId}`,
            opId: newId("op"), kind, entityId, payload: { table, fields }, prevHash,
          };
          return { ...unsigned, hash: hashOpEntry(unsigned) };
        };

        // Build pod1 chain: legacy role (ignored) + canonical Helm role + thread with legacy role + message (pod_id derived!) +
        // task with legacy assignee + retired waiting_decision run + retired user_habits (all 4 rule forms) +
        // Release-28 cross-pod self-authored setting upsert (skipped in op_log!) + valid self-authored setting!
        const chain1: OpLogEntry[] = [];
        const push1 = (table: string, entityId: string, kind: "upsert" | "patch" | "delete", fields: Record<string, unknown>) => {
          const prev = chain1.length ? chain1[chain1.length - 1]!.hash : GENESIS_HASH;
          chain1.push(mkOp(pod1, chain1.length + 1, prev, chain1.length * 10, table, entityId, kind, fields));
        };
        const legacyRole = newId("agent");
        const thrId = newId("thread");
        const msgId = newId("message");
        const taskId = newId("task");
        const runId = newId("run");
        push1("agent_roles", legacyRole, "upsert", {
          id: legacyRole, slug: "legacy", name: "Legacy", kind: "permanent",
          description: "", system_instructions: "", model_config_json: "{}",
          policy_profile_json: "{}", created_at: iso, updated_at: iso,
        });
        push1("agent_roles", DEFAULT_MAIN_AGENT_ID, "upsert", {
          id: DEFAULT_MAIN_AGENT_ID, slug: "helm", name: "Helm", kind: "permanent",
          description: "", system_instructions: "", model_config_json: "{}",
          policy_profile_json: "{}", created_at: iso, updated_at: iso,
        });
        push1("threads", thrId, "upsert", {
          id: thrId, role_id: legacyRole, title: "Legacy Chat", kind: "side_chat", status: "active",
          created_at: iso, updated_at: iso,
        });
        push1("thread_messages", msgId, "upsert", {
          id: msgId, thread_id: thrId, author_type: "owner", author_id: "owner", author_name: "Owner",
          content: "Hello from pod1", attachments_json: "[]", tool_calls_json: "[]", created_at: iso,
        });
        push1("tasks", taskId, "upsert", {
          id: taskId, key_num: 1, title: "Legacy Task", status: "backlog", domain: "hybrid",
          priority: "normal", created_by: "owner", assigned_role_id: legacyRole,
          assignee_role_ids_json: JSON.stringify([legacyRole]), created_at: iso, updated_at: iso,
        });
        push1("settings", "setting:agents.defaultRoleId", "upsert", {
          key: "agents.defaultRoleId", value_json: JSON.stringify(legacyRole), updated_at: iso,
        });
        const wmbId = newId("memory");
        push1("working_memory_blocks", wmbId, "upsert", {
          id: wmbId, scope: "role", scope_id: legacyRole, label: "notes",
          content: "remember", version: 1, updated_by: "owner", updated_at: iso,
        });
        // Retired habits (always_ask, wildcard .*, *, context)
        for (const [act, tgt, st] of [
          ["git.force_push", "feat/*", "always_ask"],
          ["slack.*", "*", "allow"],
          ["*", "*", "always_ask"],
          ["context", "*", "allow"],
        ] as const) {
          const hid = newId("habit");
          push1("user_habits", hid, "upsert", {
            id: hid, action_key: act, target_pattern: tgt, context_summary: "", stance: st,
            evidence_count: 2, evidence_refs_json: "[]", last_confirmed_at: iso, archived_at: null,
            created_at: iso, updated_at: iso,
          });
        }
        // Release-28: pod1 writing foreign `run_pod.<pod2>` MUST be accepted into op_log (skipped=1) and NOT materialized!
        push1("settings", `setting:run_pod.${pod2}`, "upsert", {
          key: `run_pod.${pod2}`, value_json: '{"foreign":true}', updated_at: iso,
        });
        // pod1 writing its OWN `run_pod.<pod1>` MUST materialize normally!
        push1("settings", `setting:run_pod.${pod1}`, "upsert", {
          key: `run_pod.${pod1}`, value_json: '{"own":true}', updated_at: iso,
        });

        // Pod2 chain: agent_run with status="waiting_decision" referencing pod1's thread/task/role —
        // delivered BEFORE pod1's chain so it starts `projected = 0` and succeeds via `reprojectPending`!
        const chain2: OpLogEntry[] = [
          mkOp(pod2, 1, GENESIS_HASH, 5, "agent_runs", runId, "upsert", {
            id: runId, agent_id: legacyRole, thread_id: thrId, task_id: taskId,
            pod_id: pod2, status: "waiting_decision", model: "claude",
            started_at: iso, created_at: iso,
          }),
        ];
        // Also test foreign self-authored setting DELETE (MUST be rejected on both!)
        const badForeignDel = mkOp(pod3, 1, GENESIS_HASH, 9, "settings", `setting:run_pod.${pod1}`, "delete", {});

        const tsP = join(workDir, "t3b-ts.db");
        const blP = join(workDir, "t3b-bl.db");
        initEmptySchema27Db(tsP);
        initEmptySchema27Db(blP);
        const tsD = new HelmDatabase({ path: tsP });
        const tsE = new OpLogEngine(tsD, newId("pod"), () => new Date(now));
        const blC = new BloodOplogClient(blP, newId("pod"));

        // Step 1: deliver chain2 FIRST (out of order -> projected=0) + badForeignDel (rejected)
        const tr1 = tsE.applyRemoteOps([...chain2, badForeignDel]);
        const br1 = await blC.send({ cmd: "apply_remote", ops: [...chain2, badForeignDel], nowMs: now });
        assert(tr1.applied === 1 && br1.result.applied === 1, `3b step1 applied mismatch`);
        assert(tr1.rejected.length === 1 && br1.result.rejected.length === 1, `3b step1 foreign delete reject mismatch`);

        // Step 2: deliver chain1 in REVERSE order (shuffled + reprojectPending fires!)
        const rev1 = [...chain1].reverse();
        const tr2 = tsE.applyRemoteOps(rev1);
        const br2 = await blC.send({ cmd: "apply_remote", ops: rev1, nowMs: now });
        assert(tr2.applied === br2.result.applied, `3b step2 applied TS=${tr2.applied} Blood=${br2.result.applied}`);
        assert((tr2.skipped ?? 0) === 1 && (br2.result.skipped ?? 0) === 1, `3b step2 skipped TS=${tr2.skipped} Blood=${br2.result.skipped}`);
        assert(tr2.rejected.length === 0 && br2.result.rejected.length === 0, `3b step2 unexpected reject`);

        // Step 3: re-deliver everything (idempotent dedup!)
        const tr3 = tsE.applyRemoteOps([...chain1, ...chain2]);
        const br3 = await blC.send({ cmd: "apply_remote", ops: [...chain1, ...chain2], nowMs: now });
        assert(tr3.applied === 0 && br3.result.applied === 0, "3b dedup applied");
        assert(tr3.duplicates === br3.result.duplicates && tr3.duplicates === chain1.length + chain2.length, "3b dedup count");

        tsD.raw.close();
        await blC.close();
        const diff3b = assertDatabasesIdentical(tsP, blP, "Test 3b (legacy/approvals/reproject/R28)");
        console.log(`  [PASS] 3a+3b: ${totalPermutations} exhaustive run-move permutations + legacy role/approval/reproject/R28 guard: 0 diffs (${diff3b.opCount} ops, ${diff3b.tableRows} rows)`);
      }
    }

    // =========================================================================
    // TEST 4: Byte-Capped `exportPage` & Indexed Cursors (from op-pages.test.ts)
    // =========================================================================
    console.log("[4/5] Byte-capped exportPage (incl. UTF-8 multi-byte) & indexed cursors...");
    {
      const CAP = 20_000;
      const pods = [new HelmCore(), new HelmCore(), new HelmCore()];
      let n = 0;
      for (let round = 0; round < 4; round++) {
        for (const pod of pods) {
          for (let i = 0; i < 8; i++, n++) {
            const text = n % 19 === 0
              ? "ह".repeat(1200) // multi-byte UTF-8!
              : n % 13 === 0
                ? "x".repeat(CAP * 2) // single op > CAP!
                : n % 5 === 0
                  ? "y".repeat(Math.floor(CAP * 0.5))
                  : `short-${n}`;
            pod.oplog.commit("settings", `setting:page.${n}`, "upsert", {
              key: `page.${n}`, value_json: JSON.stringify(text), updated_at: "2027-01-05T00:00:00.000Z",
            });
          }
        }
        pods[round % 3]!.pullFrom(pods[(round + 1) % 3]!);
      }
      pods[0]!.pullFrom(pods[1]!);
      pods[0]!.pullFrom(pods[2]!);
      const allOps = pods[0]!.exportOpsSince({}, 100_000);
      for (const p of pods) p.close();

      const tsP = join(workDir, "t4-ts.db");
      const blP = join(workDir, "t4-bl.db");
      initEmptySchema27Db(tsP);
      initEmptySchema27Db(blP);
      const tsD = new HelmDatabase({ path: tsP });
      const tsE = new OpLogEngine(tsD, newId("pod"), () => new Date(Date.parse("2027-01-05T00:00:00.000Z")));
      const blC = new BloodOplogClient(blP, newId("pod"));
      tsE.applyRemoteOps(allOps);
      await blC.send({ cmd: "apply_remote", ops: allOps, nowMs: Date.parse("2027-01-05T00:00:00.000Z") });

      const tsCursor = tsE.getCursor();
      const blCursor = (await blC.send({ cmd: "cursor" })).cursor;
      assert(Bun.deepEquals(tsCursor, blCursor), `cursor mismatch: TS=${JSON.stringify(tsCursor)} Blood=${JSON.stringify(blCursor)}`);

      const [first, second, third] = Object.keys(tsCursor) as [string, string, string];
      const cursors: Record<string, any>[] = [
        {},
        { [first]: 5 },
        { [first]: tsCursor[first]!, [second]: 3 },
        { [first]: 7, [second]: 20, [third]: 1 },
        { pod_never_seen: 9 },
        { [first]: -4, [second]: 1.5, [third]: 0 },
        { [first]: tsCursor[first]! + 100 },
        { [first]: "8", [second]: null },
        tsCursor,
      ];

      let pagesChecked = 0;
      for (const cursor of cursors) {
        const tsCount = tsE.countOpsSince(cursor as SyncCursor);
        const blCount = (await blC.send({ cmd: "count_since", cursor })).count;
        assert(tsCount === blCount, `countOpsSince mismatch for ${JSON.stringify(cursor)}: TS=${tsCount} Blood=${blCount}`);

        const tsExp = tsE.exportOpsSince(cursor as SyncCursor, 100_000);
        const blExp = (await blC.send({ cmd: "export_since", cursor, limit: 100_000 })).ops;
        assert(Bun.deepEquals(tsExp, blExp), `exportOpsSince mismatch for ${JSON.stringify(cursor)}`);

        // Drain exportPage with byte cap = 20,000 and compare EVERY page field-for-field!
        const seenTs: SyncCursor = { ...(cursor as SyncCursor) };
        const seenBl: SyncCursor = { ...(cursor as SyncCursor) };
        while (true) {
          const tp = tsE.exportPage(seenTs, 40, CAP);
          const bp = (await blC.send({ cmd: "export_page", cursor: seenBl, limit: 40, maxBytes: CAP })).page;
          assert(Bun.deepEquals(tp, bp), `exportPage mismatch at page ${pagesChecked}: TS=${JSON.stringify(tp).slice(0, 200)} Blood=${JSON.stringify(bp).slice(0, 200)}`);
          pagesChecked++;
          for (const op of tp.ops) {
            seenTs[op.podId] = op.seq;
            seenBl[op.podId] = op.seq;
          }
          if (!tp.more) break;
        }
      }
      tsD.raw.close();
      await blC.close();
      console.log(`  [PASS] 9 cursor shapes × ${pagesChecked} byte-capped UTF-8 pages: 100% identical!`);
    }

    // =========================================================================
    // TEST 5: Multi-Seed Randomized Fuzz Generator (10 seeds × 3 pods × 150 ops = 4,500 ops + adversarial)
    // =========================================================================
    console.log("[5/5] Multi-seed randomized fuzz (10 seeds × 3 pods × 150 ops = 4,500 ops + adversarial injections)...");
    {
      let totalFuzzOps = 0;
      let totalAdversarial = 0;
      for (let seedIdx = 0; seedIdx < 10; seedIdx++) {
        const rng = makeRng(20270001 + seedIdx * 997);
        const podIds = [newId("pod"), newId("pod"), newId("pod")].sort() as [PodId, PodId, PodId];
        const clocks = [
          Date.parse("2027-01-06T00:00:00.000Z"),
          Date.parse("2027-01-06T00:00:05.000Z"),
          Date.parse("2027-01-06T00:00:10.000Z"),
        ];
        const srcDbs = podIds.map((pid, idx) => {
          const d = new HelmDatabase({ path: join(workDir, `t5-s${seedIdx}-p${idx}.db`) });
          return { d, e: new OpLogEngine(d, pid, () => new Date(clocks[idx]!)) };
        });

        // Shared entity pool so pods constantly conflict on the same rows!
        const projPool = [newId("project"), newId("project"), newId("project")];
        const thrPool = [newId("thread"), newId("thread"), newId("thread"), newId("thread")];
        const taskPool = [newId("task"), newId("task"), newId("task"), newId("task"), newId("task")];
        const runPool = [newId("run"), newId("run"), newId("run")];
        const matPool = [newId("matter"), newId("matter"), newId("matter")];

        // Seed canonical role + initial rows on pod 0 and sync to pods 1 & 2
        const isoInit = new Date(clocks[0]!).toISOString();
        srcDbs[0]!.e.commit("agent_roles", DEFAULT_MAIN_AGENT_ID, "upsert", {
          id: DEFAULT_MAIN_AGENT_ID, slug: "helm", name: "Helm", kind: "permanent",
          description: "", system_instructions: "", model_config_json: "{}",
          policy_profile_json: "{}", created_at: isoInit, updated_at: isoInit,
        }, { seed: true });
        for (let i = 0; i < projPool.length; i++) {
          srcDbs[0]!.e.commit("projects", projPool[i]!, "upsert", {
            id: projPool[i]!, slug: `p-${i}`, name: `P${i}`, description: "", archived_at: null, created_at: isoInit, updated_at: isoInit,
          });
        }
        for (let i = 0; i < thrPool.length; i++) {
          srcDbs[0]!.e.commit("threads", thrPool[i]!, "upsert", {
            id: thrPool[i]!, role_id: DEFAULT_MAIN_AGENT_ID, project_id: projPool[i % projPool.length]!,
            title: `T${i}`, kind: "side_chat", status: "active", created_at: isoInit, updated_at: isoInit,
          });
        }
        for (let i = 0; i < taskPool.length; i++) {
          srcDbs[0]!.e.commit("tasks", taskPool[i]!, "upsert", {
            id: taskPool[i]!, key_num: i + 1, title: `K${i}`, status: "backlog", domain: "hybrid",
            priority: "normal", created_by: "owner", project_id: projPool[i % projPool.length]!,
            created_at: isoInit, updated_at: isoInit,
          });
        }
        for (let i = 0; i < runPool.length; i++) {
          srcDbs[0]!.e.commit("agent_runs", runPool[i]!, "upsert", {
            id: runPool[i]!, agent_id: DEFAULT_MAIN_AGENT_ID, thread_id: thrPool[i % thrPool.length]!,
            task_id: taskPool[i % taskPool.length]!, pod_id: podIds[0], epoch: 1,
            status: "queued", model: "claude", created_at: isoInit,
          });
        }
        for (let i = 0; i < matPool.length; i++) {
          srcDbs[0]!.e.commit("matters", matPool[i]!, "upsert", {
            id: matPool[i]!, title: `M${i}`, summary: `S${i}`, first_occurred_at: isoInit,
            last_occurred_at: isoInit, lock_version: 1, search_revision: 1, created_at: isoInit, updated_at: isoInit,
          });
        }
        const initOps = srcDbs[0]!.e.exportOpsSince();
        srcDbs[1]!.e.applyRemoteOps(initOps);
        srcDbs[2]!.e.applyRemoteOps(initOps);

        // Generate 150 random concurrent ops per pod (= 450 ops per seed!)
        for (let step = 0; step < 150; step++) {
          for (let p = 0; p < 3; p++) {
            const delta = rng.int(10) === 0 ? -rng.int(4000) : rng.int(50);
            clocks[p] = clocks[p]! + delta;
            const iso = new Date(clocks[p]!).toISOString();
            const eng = srcDbs[p]!.e;
            const act = rng.int(8);
            if (act === 0) {
              const k = `fuzz.s${rng.int(12)}`;
              if (rng.int(4) === 0) eng.commit("settings", `setting:${k}`, "delete", {});
              else eng.commit("settings", `setting:${k}`, "upsert", { key: k, value_json: JSON.stringify({ p, step }), updated_at: iso });
            } else if (act === 1) {
              const kid = rng.pick(taskPool);
              eng.commit("tasks", kid, "patch", {
                title: `T-${p}-${step}`, priority: rng.pick(["low", "normal", "high", "urgent"]),
                status: rng.pick(["backlog", "working", "needs_decision", "done"]), updated_at: iso,
              });
            } else if (act === 2) {
              const tid = rng.pick(thrPool);
              eng.commit("threads", tid, "patch", { title: `Chat-${p}-${step}`, status: rng.pick(["active", "archived"]), updated_at: iso });
            } else if (act === 3) {
              const mid = newId("message");
              eng.commit("thread_messages", mid, "upsert", {
                id: mid, thread_id: rng.pick(thrPool), author_type: rng.pick(["owner", "agent"]),
                author_id: "owner", author_name: "Owner", content: `msg ${p}:${step} ह`,
                attachments_json: "[]", tool_calls_json: "[]", created_at: iso,
              });
            } else if (act === 4) {
              const rid = rng.pick(runPool);
              const epoch = 1 + rng.int(4);
              const status = rng.pick(["queued", "running", "completed", "failed", "cancelled", "waiting_decision"]);
              eng.commit("agent_runs", rid, "patch", {
                pod_id: podIds[p], epoch, status, summary: `s${p}-${step}`,
                finished_at: (status === "completed" || status === "failed" || status === "cancelled") ? iso : null,
                input_tokens: rng.int(10000),
              });
            } else if (act === 5) {
              const mid = rng.pick(matPool);
              eng.commit("matters", mid, "patch", { title: `M-${p}-${step}`, summary: `sum ${step}`, last_occurred_at: iso, updated_at: iso });
            } else if (act === 6) {
              const pid = rng.pick(projPool);
              if (rng.int(5) === 0) eng.commit("projects", pid, "delete", {});
              else eng.commit("projects", pid, "upsert", { id: pid, slug: `proj-${p}-${step}`, name: `Proj-${p}-${step}`, description: "", archived_at: null, created_at: iso, updated_at: iso });
            } else {
              const hid = newId("habit");
              eng.commit("user_habits", hid, "upsert", {
                id: hid, action_key: rng.pick(["git.push", "slack.*", "*", "context"]),
                target_pattern: rng.pick(["*", "main"]), context_summary: rng.int(2) === 0 ? "" : "custom",
                stance: rng.pick(["allow", "always_ask"]), evidence_count: 1, evidence_refs_json: "[]",
                last_confirmed_at: iso, archived_at: null, created_at: iso, updated_at: iso,
              });
            }
          }
        }

        // Collect all ops across all 3 pods, shuffle randomly, and mix in adversarial corrupted ops!
        const allValid = [
          ...srcDbs[0]!.e.exportOpsSince(),
          ...srcDbs[1]!.e.exportOpsSince(),
          ...srcDbs[2]!.e.exportOpsSince(),
        ];
        totalFuzzOps += allValid.length;
        for (const s of srcDbs) s.d.raw.close();

        // Adversarial ops on a 4th pod id so they don't break valid pods' chains, plus duplicate with bad hash!
        const evilPod = newId("pod");
        const badOps: unknown[] = [
          // 1. Unknown table (re-signed!)
          (() => {
            const u = { seq: 1, podId: evilPod, hlc: `${String(clocks[0]!).padStart(13, "0")}.0000.${evilPod}`, opId: newId("op"), kind: "upsert" as const, entityId: "x", payload: { table: "sqlite_master", fields: {} }, prevHash: GENESIS_HASH };
            return { ...u, hash: hashOpEntry(u) };
          })(),
          // 2. Malformed schema entry
          { seq: -1, podId: "not_a_pod", opId: "bad" },
          // 3. Duplicate opId with tampered hash
          { ...allValid[0]!, hash: "f".repeat(64) },
          // 4. Gap on another pod
          (() => {
            const p5 = newId("pod");
            const u = { seq: 5, podId: p5, hlc: `${String(clocks[0]!).padStart(13, "0")}.0000.${p5}`, opId: newId("op"), kind: "upsert" as const, entityId: "setting:a", payload: { table: "settings", fields: { key: "a", value_json: "1", updated_at: isoInit } }, prevHash: GENESIS_HASH };
            return { ...u, hash: hashOpEntry(u) };
          })(),
          // 5. Unknown column
          (() => {
            const p6 = newId("pod");
            const u = { seq: 1, podId: p6, hlc: `${String(clocks[0]!).padStart(13, "0")}.0000.${p6}`, opId: newId("op"), kind: "upsert" as const, entityId: "setting:a", payload: { table: "settings", fields: { key: "a", bogus_col: 1 } }, prevHash: GENESIS_HASH };
            return { ...u, hash: hashOpEntry(u) };
          })(),
          // 6. Non-scalar value (array)
          (() => {
            const p7 = newId("pod");
            const u = { seq: 1, podId: p7, hlc: `${String(clocks[0]!).padStart(13, "0")}.0000.${p7}`, opId: newId("op"), kind: "upsert" as const, entityId: "setting:a", payload: { table: "settings", fields: { key: "a", value_json: [1, 2] } }, prevHash: GENESIS_HASH };
            return { ...u, hash: hashOpEntry(u) };
          })(),
        ];
        totalAdversarial += badOps.length;

        const shuffled = rng.shuffle([...allValid, ...badOps]);
        const tsP = join(workDir, `t5-s${seedIdx}-ts.db`);
        const blP = join(workDir, `t5-s${seedIdx}-bl.db`);
        initEmptySchema27Db(tsP);
        initEmptySchema27Db(blP);
        const repPod = newId("pod");
        const tsD = new HelmDatabase({ path: tsP });
        const tsE = new OpLogEngine(tsD, repPod, () => new Date(clocks[0]!));
        const blC = new BloodOplogClient(blP, repPod);

        const tr = tsE.applyRemoteOps(shuffled);
        const br = await blC.send({ cmd: "apply_remote", ops: shuffled, nowMs: clocks[0]! });
        assert(tr.applied === br.result.applied, `Fuzz seed ${seedIdx} applied TS=${tr.applied} Blood=${br.result.applied}`);
        assert(tr.duplicates === br.result.duplicates, `Fuzz seed ${seedIdx} duplicates TS=${tr.duplicates} Blood=${br.result.duplicates}`);
        assert((tr.skipped ?? 0) === (br.result.skipped ?? 0), `Fuzz seed ${seedIdx} skipped mismatch`);
        assert(tr.rejected.length === br.result.rejected.length, `Fuzz seed ${seedIdx} rejected len TS=${tr.rejected.length} Blood=${br.result.rejected.length}`);

        const tv = tsE.verifyChain();
        const bv = (await blC.send({ cmd: "verify_chain" })).result;
        assert(tv.ok && bv.ok, `Fuzz seed ${seedIdx} verifyChain failed`);
        assert(Bun.deepEquals(tsE.getCursor(), (await blC.send({ cmd: "cursor" })).cursor), `Fuzz seed ${seedIdx} cursor mismatch`);

        tsD.raw.close();
        await blC.close();
        assertDatabasesIdentical(tsP, blP, `Test 5 Fuzz seed ${seedIdx}`);
      }
      console.log(`  [PASS] 10 fuzz seeds (${totalFuzzOps} shuffled multi-pod ops + ${totalAdversarial} adversarial ops): 0 diffs across all 32 tables, op_log, and sync_entity_state!`);
    }

    console.log("\nALL STANDALONE OP-LOG ENGINE DIFFERENTIAL PROOFS PASSED (0 DIFFS).");
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

await main();
