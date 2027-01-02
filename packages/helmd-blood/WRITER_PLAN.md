# One-Piece Writer Cutover Plan (`helmd-blood`)

## Why the Writer Moves as ONE Piece (Never Table-by-Table)

In Round 2 (`tests/wire-contract/writer-safety-stress.ts`), we proved why two processes cannot safely write to `helm.db` simultaneously:

1. **Single hash-chained `op_log` per `pod_id`:** Every mutation across all 32 `SYNCED_TABLES` shares one contiguous `pod_seq` sequence and one SHA-256 `prev_hash -> hash` chain per `pod_id`. Two processes using `DEFERRED` transactions race on `pod_seq`, hit `UNIQUE(pod_id, pod_seq)` failures, or fork the chain on restart.
2. **Single monotonic HLC clock in memory:** `OpLogEngine` holds `hlcState` in RAM (`wallMs`, `counter`, `podId`). Two independent processes advance `hlcState` blindly, causing duplicate/out-of-order HLC timestamps on clock skew or sub-millisecond bursts.
3. **Six in-process reactive subscribers wired directly to `core.oplog`:**
   - `packages/core/src/core.ts:357` — `afterProjection`: maintains the pod-local mark-free `message_search_fts` index whenever `thread_messages`, `task_messages`, or `chat_uis` project.
   - `packages/core/src/core.ts` (`HelmCore.subscribe`) — emits `HelmStreamEvent`s (`task.*`, `thread.*`, `message.*`, `run.*`, `settings.*`, `mesh.sync.progress`, etc.) to `/ws` clients and appends to the `sinceSeq` replay ring.
   - `packages/daemon/src/continuity/index.ts:264` — `Desk.onOp`: reacts to `agent_runs`, `runPlacement`, `quietTime`, and handover state changes.
   - `packages/daemon/src/server.ts:467` — watches `local.hub.config` changes to reconnect/reconfigure Hub client.
   - `packages/daemon/src/server.ts:736` — watches remote `automations.*` mesh settings to trigger `scheduleMeshReconcile("automations")`.
   - `packages/daemon/src/server.ts:741` — watches remote `updates.(autoUpdate|repo)` config and replicated `devices.revoked.*` (closing connections or rotating the main key for legacy device sign-out).

Because every table shares one `op_log` chain, one HLC, and one subscriber bus, moving one table's writes (e.g. `settings.set`) to Blood while leaving `tasks` or `threads` in TypeScript creates a dual-writer split-brain. **Therefore, the entire SQLite writer moves atomically in ONE piece.**

---

## Two-Half Execution Plan

### Half 1 (Round 3 — THIS ROUND, Zero Production Cutover)

Build and prove the standalone pure-Blood op-log engine library (`packages/helmd-blood/oplog/`, package `helmd_oplog`) with **no daemon around it** (no `http`, no `tls`, no network):

- **Canonical JSON (`canonical.blood`):** Recursive sorted-key RFC 8259 serialization matching `packages/core/src/util/canonical.ts` byte-for-byte.
- **Hybrid Logical Clock (`hlc.blood`):** `<wallMs:13d>.<counter:4x>.<podId>` encode/decode/tick/merge with 16-bit counter overflow rollover (`> 0xffff -> wallMs + 1, counter = 0`), plus `RunClock` (`<hlc>@<epoch>@<podId>`), `outranks`, `laterRunWrite`, and `runStatusWins`.
- **Op-Log Engine (`engine.blood`):**
  - `commit(table, entity_id, kind, fields, seed)` inside `BEGIN IMMEDIATE` (ticks HLC, assigns contiguous `pod_seq`, computes `sha256(prevHash + canonicalJson(entry sans hash))` via AWS-LC, inserts `op_log`, materializes).
  - `apply_remote(ops_json)` inside `BEGIN IMMEDIATE` (strict schema/table/column/scalar/entity-table/release-28 self-authored settings validation, per-pod ordering, idempotent `opId` dedup, fork/gap/`prevHash`/hash/HLC-pod checks, broken-pod short-circuit, legacy cross-pod self-authored setting skip without materializing, 8-pass `reprojectPending`).
  - `verify_chain(pod_id?)`, `get_cursor()`, `count_ops_since(cursor)`, `export_ops_since(cursor, limit)`, `export_page(cursor, limit, max_bytes)` (counting UTF-8 bytes + `OP_ENVELOPE_BYTES = 330`).
- **Materializer (`materialize.blood`):** All 32 `SYNCED_TABLES`, per-field LWW merge in `sync_entity_state`, `agent_runs` epoch/status/cancellation `mergeRun`, delete tombstone + resurrection (`deleted_hlc > maxClock`), `canonicalizeRoleRefs`, `withoutApprovals` (retired `waiting_decision` + `user_habits` sentence synthesis), `agent_roles` non-main ignore, `thread_messages`/`task_messages` local `pod_id` derivation from origin HLC, `INSERT ... ON CONFLICT(pk) DO UPDATE`.
- **Differential Proof (`tests/wire-contract/oplog-engine-diff.ts`):** Feed identical streams (5,000 writes both TS→Blood and Blood→TS, two-pod & three-pod replication, exhaustive `agent_runs` handover permutations `mixes()`, retired approvals, release-28 cross-pod settings skip, byte-capped UTF-8 `exportPage`, and multi-seed randomized fuzz streams) into both `OpLogEngine` (TS) and `helmd_oplog` (Blood) on throwaway Schema-27 databases, asserting **exact equality** of every `op_log` row/hash/seq/hlc/payload, every `sync_entity_state` row, and every row of all 32 materialized tables.
- **Live `helmd-blood` unchanged:** TypeScript remains the sole writer of the real database throughout Round 3.

### Half 2 (Next Round — Atomic Live Writer Cutover)

Once `helmd_oplog` is proven bit-for-bit identical on all streams, flip live ownership in a single, all-or-nothing cutover:

1. **Dedicated single-writer Blood worker (`--writer`):**
   - Owns the **only** read-write SQLite handle to `helm.db` (plus `PRAGMA journal_mode=WAL`, `PRAGMA synchronous=NORMAL`, `PRAGMA foreign_keys=ON`, `BEGIN IMMEDIATE`).
   - Runs schema migrations (`PRAGMA user_version` 1..27+) on startup in Blood before accepting traffic.
   - Hosts `helmd_oplog`, the `afterProjection` FTS5 `message_search_fts` updater, the `/ws` EventHub + `sinceSeq` replay ring buffer, and the repository write RPCs (settings, projects, threads/messages, tasks/breadcrumbs/comments, memory matters, triggers, clips/files/attachments metadata, device pairing/revocation).
   - Emits op notifications over a local UDS event stream so the remaining TS runtime child (`agents/runtime.ts`, `continuity/index.ts`, Hub/connectors) receives every local and remote op immediately in arrival order.
2. **TypeScript becomes a read/write client of Blood `--writer`:**
   - TS `helmd` no longer opens `helm.db` read-write (or only calls Blood `--writer` over loopback/UDS for `commit`, `applyRemoteOps`, and run/continuity mutations).
   - Zero dual-writer window exists at any point: before the cutover commit, TS is the sole writer; after the cutover commit, Blood `--writer` is the sole writer.
3. **Cutover Gates (must all be green before enabling by default):**
   - Full wire contract suite (`g1` 39 routes + 214 RPCs, `g2` CRUD + live `/ws` + `sinceSeq` resume, `g3` files/clips/attachments + 2-pod Hub replication) passes 100%.
   - 5,000-write concurrent stress test with restarts of `--writer` and TS child verifies unbroken `op_log` chain, zero `SQLITE_BUSY` failures, and 100% two-pod convergence.
   - Crash/trap test: killing `--writer` mid-request rolls back any in-flight `BEGIN IMMEDIATE` transaction cleanly, supervisor restarts `--writer` in < 10 ms, and clients reconnect + resume via `sinceSeq` without losing events.
4. **Rollback Safety:**
   - Because `helmd_oplog` writes the **exact same Schema-27 SQLite tables, canonical JSON, HLC format, and SHA-256 hash chain** as TypeScript, switching back to standalone TS `helmd` on an existing database requires zero migration and loses zero rows.
