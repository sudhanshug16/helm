# `packages/helmd-blood`

## One-Writer Rule (Read First)

> **Rule: Exactly one process writes to `helm.db` (`op_log`, `sync_entity_state`, and every synced table).**
> While TypeScript `helmd` still owns any table or event listener, **TypeScript is the sole writer**, and Blood forwards every mutating RPC/HTTP request to TypeScript over loopback (`127.0.0.1`). Blood opens `helm.db` and `pairing.sqlite` **read-only** (`SQLITE_OPEN_READONLY`) for migrated read endpoints until an entire table group (including its `/ws` broadcasts, `Desk.onOp` hooks, and Hub sync triggers) moves to Blood together.

### Why two-process writes were disproved (code audit + 5,000-write stress proof)

Auditing `packages/core/src` and `packages/daemon/src` and running `tests/wire-contract/writer-safety-stress.ts` (5,000 concurrent writes across `quietTime.set` + `projects.update` with mid-flight worker restarts) proved that appending to `op_log` from both Blood and TypeScript is **unsafe**:

1. **In-memory HLC state in TypeScript (`packages/core/src/oplog/sync.ts:250-286`):** `OpLogEngine.hlcState` is loaded once from `SELECT MAX(hlc) FROM op_log` at startup and ticked only in memory. Under dual-process writes, TypeScript does not observe Blood's same-millisecond HLC increments, causing real HLC monotonicity regressions (**8 regressions** measured in 5,000 concurrent writes).
2. **`BEGIN DEFERRED` transaction lock upgrade races (`packages/core/src/db/database.ts:76`):** `HelmDatabase.tx()` uses `bun:sqlite`'s default `BEGIN DEFERRED`. Reading `lastOf(podId)` acquires a `SHARED` lock and then upgrades to `RESERVED` on `INSERT INTO op_log`; SQLite immediately fails lock-upgrade conflicts with `SQLITE_BUSY` (`database is locked`) without honoring `busy_timeout`. Simultaneously, reading `last_op` outside `BEGIN IMMEDIATE` collides on `UNIQUE(pod_id, pod_seq)`. Under 5,000 concurrent writes, dual-writer mode failed **211 writes** (`113` Blood setting failures + `98` TS `database is locked` errors).
3. **Silent loss of `/ws` broadcasts and daemon reactions:**
   - `quietTime.set` (`packages/core/src/core.ts:1485`) emits `quiet_time.changed` to `core.subscribe` → `EventHub.publish` (`packages/daemon/src/server.ts:409-411`) so desktop/mobile `/ws` clients update live. Direct Blood SQLite writes emitted **0 of 2,387** `quiet_time.changed` events on `/ws`.
   - `runPlacement.set` triggers `Desk.onOp` (`packages/daemon/src/continuity/index.ts:1335-1340`), which calls `this.nudge()` (immediately re-evaluating which computer runs queued agent turns) and schedules `this.syncOps()` within 500 ms. Direct Blood writes bypassed both.
   - Other `settings` keys trigger `updates.configChanged()`, `closeDeviceConnections(revokedDeviceId)`, and `scheduleMeshReconcile("automations")` in `packages/daemon/src/server.ts:659-675`.

With the **One-Writer Rule** enforced (Blood serves reads via its own read-only SQLite handle; all writes proxy to TypeScript over loopback): **0 write errors, 0 HLC regressions, 0 hash/seq breaks, all `/ws` `quiet_time.changed` events delivered, and 100% byte-for-byte replication convergence to a second computer over Hub.**

---

## Architecture (Pure-Blood Front Door)

- **Zero C in `packages/helmd-blood/daemon/`:** All HTTP/1.1 parsing, routing, reverse-proxying, WebSocket multiplexing, and child supervision are written in pure Blood (`0.0.28`). The only C in this workspace is the bundled SQLite 3.49.1 amalgamation + thin FFI shim in `packages/helmd-blood/sqlite/` and Blood's `crypto.awslc` / `tls.awslc` packages.
- **Front-door supervisor (`daemon/main.blood`, `daemon/supervisor.blood`, `daemon/ws_mux.blood`):**
  - Uses Blood's `http.BoundServer` + `http.Exchange` + `http.PipeLane.Live` (single-threaded `std.sys.Poller` kqueue/epoll event loop with built-in HTTP/1.1 keep-alive connection pooling to both the Blood worker and TypeScript upstream).
  - Enforces RFC 9110/9112 framing (rejects duplicate/conflicting `Content-Length`, `Content-Length` + `Transfer-Encoding`, `obs-fold`, oversized heads `431`, slow clients `408`; handles byte-by-byte heads, pipelining, and chunked uploads).
  - Routes `POST /api/rpc` using `helmd_protocol.parse_rpc_envelope_strict` (`std.json.Pull`), shared verbatim by both front door and worker: ignores `"method"` inside strings/nested objects and rejects duplicate top-level `"method"` / `"id"` / `"params"` keys with HTTP `400` before dispatch.
  - Multiplexes all upgraded WebSocket connections (`/ws`, `/ws/events`, `/ws/chrome-ext`, `/ws/desktop`) on **one** dedicated `std.sys.Poller` thread (`WsMux`) — 300+ open WebSockets use **2 OS threads total** in the supervisor.
- **Isolated Blood worker (`--worker`):**
  - Runs all Blood request handlers and read-only SQLite queries in a separate child process so a Blood runtime trap (`exit 101`) never kills the supervisor or drops open `/ws` connections. The supervisor detects the dead worker in `Exchange.on_send`, rewrites the status to `500`, and respawns the worker in ~3–5 ms.
- **What can still trap in the supervisor:**
  - The supervisor only owns sockets, children, and the minimal routing table. A Blood runtime trap (`bounds_check`, integer overflow, OOM abort) inside `pkg/http`, `supervisor.blood`, or `ws_mux.blood` would still terminate the supervisor process (exit `101`). To minimize that surface: zero business logic, zero SQLite access, and zero user-script execution ever run inside the supervisor; all loops check bounds explicitly and reject malformed inputs at the RFC 9112 / RFC 8259 parsers.
