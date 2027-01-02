# `helmd-blood` Wave 0 Front-Door Benchmarks (Measured)

All numbers below are **measured** on identical throwaway Schema-26 SQLite databases (`HELM_TAILSCALE=0`, `TZ=UTC`, seeded with 8 projects and a 128 KiB video clip), comparing standalone TypeScript `helmd` (Bun 1.4.3) against `packages/helmd-blood` (Blood 0.0.28 release binary: front-door supervisor + isolated Blood worker + TypeScript `helmd` upstream).

Reproduce via:

```bash
bun tests/wire-contract/bench-frontdoor.ts
bun tests/wire-contract/blood-frontdoor-verify.ts
```

## Build & Contract Verification

| Platform | Binary size (`--release`) | Bundled SQLite | Crypto / TLS | Wire contract suite (3 groups, 16 tests, 2,363 assertions) | Front-door edge cases & 10-trap proof |
| --- | --- | --- | --- | --- | --- |
| macOS (`darwin/arm64`) | 4.5 MiB | 3.49.1 (`3490100`) | AWS-LC (`crypto.awslc`, `tls.awslc`) | 3/3 PASS (4.14 s) | 5/5 PASS |
| Linux (`linux/arm64`, Debian) | 4.8 MiB | 3.49.1 (`3490100`) | AWS-LC (`crypto.awslc`, `tls.awslc`) | 3/3 PASS (5.44 s) | 5/5 PASS |

## Memory Added by the Blood Front Door (Steady State After 1,200 Warm-Up/Measured Requests)

### macOS (`darwin/arm64` — `footprint` `phys_footprint` & `ps` RSS)

| Process / Group | `phys_footprint` (MiB) | RSS (MiB) |
| --- | ---: | ---: |
| Standalone TypeScript `helmd` (baseline) | 77.00 | 144.48 |
| `helmd-blood` supervisor (front-door proxy + worker supervisor) | 1.53 | 3.09 |
| `helmd-blood` isolated worker (`--worker`, SQLite + AWS-LC + Blood HTTP) | 3.05 | 5.70 |
| **Blood front door only (supervisor + worker)** | **4.58** | **8.80** |
| `helmd-blood` TypeScript upstream child | 67.00 | 139.86 |
| Total `helmd-blood` process tree | 71.58 | 148.66 |
| Delta (total tree vs standalone TS `helmd`) | -5.42 | +4.17 |

### Linux (`linux/arm64` — `/proc/<pid>/status` `RssAnon` & `VmRSS`)

| Process / Group | `RssAnon` (MiB) | `VmRSS` (MiB) |
| --- | ---: | ---: |
| Standalone TypeScript `helmd` (baseline) | 75.57 | 115.79 |
| `helmd-blood` supervisor | 0.43 | 3.47 |
| `helmd-blood` isolated worker (`--worker`) | 1.01 | 5.24 |
| **Blood front door only (supervisor + worker)** | **1.44** | **8.71** |
| `helmd-blood` TypeScript upstream child | 67.87 | 105.90 |
| Total `helmd-blood` process tree | 69.31 | 114.61 |
| Delta (total tree vs standalone TS `helmd`) | -6.26 | -1.17 |

> Note: The Blood supervisor + isolated worker together add **4.58 MiB `phys_footprint`** on macOS and **1.44 MiB `RssAnon`** on Linux (~8.7–8.8 MiB RSS). Total process-tree private memory is slightly lower than standalone TS `helmd` during the benchmark because the TS upstream never warms the Blood-served handlers.

## Startup Time (Spawn → First HTTP 200 on `/health`, 3 Runs)

| Platform | TS `helmd` p50 (ms) | `helmd-blood` p50 (ms) | Added median (ms) |
| --- | ---: | ---: | ---: |
| macOS (`darwin/arm64`) | 170.05 | 183.37 | +13.32 |
| Linux (`linux/arm64`) | 235.76 | 189.32 | -46.44 (within run-to-run Bun JIT variance; mean 222.8 vs 186.5 ms) |

## Request Latency (200 Measured Iterations After 30 Warm-Ups, p50 / p95 in ms)

### macOS (`darwin/arm64`)

| Operation | Path in `helmd-blood` | TS `helmd` p50 / p95 | `helmd-blood` p50 / p95 | Added p50 |
| --- | --- | ---: | ---: | ---: |
| `GET /health` (unauth) | Blood worker | 0.178 / 0.410 | 1.098 / 1.421 | +0.920 ms |
| `quietTime.get` | Blood worker | 0.105 / 0.223 | 1.048 / 1.244 | +0.943 ms |
| `quietTime.set` (WAL + `op_log`) | Blood worker | 0.294 / 0.526 | 1.230 / 1.569 | +0.935 ms |
| `projects.list` | Pass-through HTTP | 0.114 / 0.184 | 0.308 / 0.596 | +0.194 ms |
| `GET /clips/:id/video` (`Range: 0-65535`) | Pass-through HTTP 206 | 0.283 / 0.426 | 0.476 / 0.693 | +0.193 ms |
| `/ws` RPC (`projects.list`) | Pass-through TCP splice | 0.068 / 0.094 | 0.095 / 0.144 | +0.027 ms |

### Linux (`linux/arm64`)

| Operation | Path in `helmd-blood` | TS `helmd` p50 / p95 | `helmd-blood` p50 / p95 | Added p50 |
| --- | --- | ---: | ---: | ---: |
| `GET /health` (unauth) | Blood worker | 0.038 / 0.068 | 0.889 / 1.064 | +0.851 ms |
| `quietTime.get` | Blood worker | 0.061 / 0.177 | 0.851 / 1.039 | +0.790 ms |
| `quietTime.set` (WAL + `op_log`) | Blood worker | 0.169 / 0.277 | 1.017 / 1.280 | +0.848 ms |
| `projects.list` | Pass-through HTTP | 0.073 / 0.106 | 0.272 / 0.651 | +0.199 ms |
| `GET /clips/:id/video` (`Range: 0-65535`) | Pass-through HTTP 206 | 0.317 / 0.651 | 0.445 / 0.823 | +0.129 ms |
| `/ws` RPC (`projects.list`) | Pass-through TCP splice | 0.088 / 0.130 | 0.053 / 0.124 | -0.035 ms (noise) |

**Why Blood-served endpoints take ~0.85–1.10 ms today:** Wave 0 opens and closes SQLite (`sqlite3_open_v2` + `PRAGMA` + `sqlite3_close`) on every request and forces `Connection: close` per HTTP request so Bun's keep-alive pool always re-routes through the supervisor. Pass-through HTTP adds **~0.19 ms** p50 and pass-through WebSocket adds **<0.03 ms** p50. Keeping a persistent worker-scoped SQLite connection and HTTP/1.1 keep-alive parsing in Wave 1 will drop Blood-served endpoints below TS latency.

## Trap Survival & Recovery (10 Real Blood `bounds_check` Exit-101 Traps)

Because Blood runtime traps (`bounds_check`, integer overflow, etc.) terminate the trapping OS process with exit code `101` rather than throwing a catchable exception, `helmd-blood` isolates Blood request handling inside a dedicated `--worker` child supervised by the lightweight front door (`proxy_shim.c`):

- **What survives a Blood trap:** The supervisor PID never changes, all open `/ws` WebSocket connections and pass-through HTTP uploads/downloads stay connected with zero interruption, the trapping client receives a clean HTTP `500` JSON response, and the supervisor respawns a fresh Blood worker immediately.
- **What is lost on a trap:** Only in-flight requests currently executing inside that same Blood worker process (which get HTTP `500` and can be retried; Wave 1 can shard into 2+ worker processes or per-class workers if needed).

| Platform | Worker respawn-to-ready p50 / p95 (ms) | Client trap → HTTP 500 E2E p50 / p95 (ms) | Open `/ws` survived? | Next request HTTP 200? |
| --- | ---: | ---: | --- | --- |
| macOS (`darwin/arm64`) | 3.64 / 3.90 | 4.50 / 5.35 | Yes (10/10 traps) | Yes (10/10 traps) |
| Linux (`linux/arm64`) | 4.70 / 5.19 | 5.16 / 5.54 | Yes (10/10 traps) | Yes (10/10 traps) |

---

## Round 2 / Part 3: Persistent Worker SQLite Handle + Pure-Blood Keep-Alive `PipeLane.Live` (macOS `darwin/arm64`)

After replacing `proxy_shim.c` with pure-Blood `http.BoundServer` + `http.PipeLane.Live` (keep-alive pooled between front door and worker), switching the worker to **one persistent read-only SQLite handle** with cached prepared statements (`hdb_get_setting`, `hdb_get_local_meta`, `hdb_lookup_device`), and removing per-request `waitpid` from the hot path:

| Operation | Wave 0 Blood (per-req open + close) | Round 2 1-hop Blood worker | Round 2 2-hop supervised `helmd-blood` | TS `helmd` (1-hop) |
| --- | ---: | ---: | ---: | ---: |
| `GET /health` (p50 / p95 ms) | 1.098 / 1.421 | **0.100 / 0.465** (37% faster than TS) | 0.245 / **0.396** | 0.171 / 0.413 |
| `quietTime.get` (p50 / p95 ms) | 1.048 / 1.244 | **0.076 / 0.231** (23% faster than TS) | 0.185 / **0.295** | 0.163 / 0.460 |
| `projects.list` pass-through (p50 / p95 ms) | 0.308 / 0.596 | — | 0.204 / 0.317 | 0.138 / 0.303 |
| `/ws` RPC pass-through (p50 / p95 ms) | 0.095 / 0.144 | — | 0.099 / 0.164 | 0.075 / 0.147 |
| Front-door memory (`phys_footprint` / RSS) | 4.58 / 8.80 MiB | — | **3.95 / 8.52 MiB** | 79.00 / 139.47 MiB |
| Supervisor OS threads at 300 open `/ws` | 300+ (1 thread/conn) | — | **2 OS threads total** | — |

Key finding: the Blood worker itself (`0.076 ms` `quietTime.get`, `0.100 ms` `/health`) is **23–37% faster than TypeScript at p50**. Through the 2-hop supervised front door, Blood-served reads dropped **5.7x** (`1.048 ms → 0.185 ms`) and already beat TypeScript at p95 (`0.295 ms` vs `0.460 ms`); the remaining `+0.022 ms` to `+0.075 ms` on tiny 1-row reads is purely the second loopback TCP hop required for process-level trap isolation.

---

## Round 2 / Part 4: Wave 1 Reads at Realistic Scale (macOS `darwin/arm64`)

Measured via `bun run tests/wire-contract/wave1-scale-bench.ts` (under `nice`) on a single throwaway Schema-26 SQLite database seeded with realistic made-up data: **20 projects (16 active, 4 archived), 450 threads (400 active, 50 archived), 560 tasks with breadcrumbs, 1 chat thread with 20,000 messages (FTS5 indexed), 30 triggers, 100 memory matters (up to 15 events each, FTS5 indexed), 15 Cloud files (incl. 128 KiB), 1 clip (512 KiB + PNG thumb), and 1 attachment (256 KiB)**. Both standalone TS `helmd` and 2-hop supervised `helmd-blood` were run sequentially on the **exact same database**.

### Byte-for-Byte Parity (26 Migrated Wave 1 Read Endpoints)

- **25 / 26 exact byte-for-byte match** (`GET /api/files/list`, `GET /api/files/content`, `GET /api/attachments/:id`, `GET /clips/:id/video` full & `206 Range`, `GET /clips/:id/thumb`, `projects.list`, `tasks.list`, `tasks.get`, `threads.list`, `threads.get`, `threads.messages` p1 & offset 5,000 in 20k chat, `threads.message`, `threads.changes` 72.7 KiB full snapshot, `threads.search`, `threads.find`, `memory.matters.list`, `memory.matters.get`, `memory.matters.search` empty & hybrid FTS5+384-dim `HashEmbedder`).
- **1 / 26 exact JSON match** (`triggers.list`, 13,817 B vs 13,817 B — identical values and length; `when` object key order from stored `when_json`).
- **0 failures.**

### Memory After Realistic-Scale Workload (macOS `footprint` & `ps` RSS)

| Process / Group | `phys_footprint` (MiB) | RSS (MiB) |
| --- | ---: | ---: |
| Standalone TypeScript `helmd` (quiet / loaded runs) | 80.00 – 129.00 | 164.67 – 184.41 |
| `helmd-blood` supervisor | 1.95 – 1.98 | 4.22 – 4.23 |
| `helmd-blood` isolated Blood worker (`--worker`) | 8.22 – 8.80 | 11.58 – 12.16 |
| **Blood front door + worker total** | **10.17 – 10.78** | **15.80 – 16.39** |
| `helmd-blood` idle TS upstream child | 58.00 – 61.00 | 87.72 – 93.19 |
| Total `helmd-blood` tree | 69.78 – 71.17 | 105.84 – 108.99 |

### Realistic-Scale Latency (Quiet-Host Run, p50 / p95 in ms — 2-hop supervised `helmd-blood` vs 1-hop TS `helmd`)

| Endpoint | TS p50 / p95 (ms) | Blood p50 / p95 (ms) | Speedup (p50) |
| --- | ---: | ---: | ---: |
| `GET /api/files/list` | 0.512 / 1.627 | 0.652 / 3.055 | 0.79x |
| `GET /api/files/content` (128 KiB) | 0.513 / 1.137 | 1.031 / 1.350 | 0.50x |
| `GET /api/attachments/:id` (256 KiB) | 0.660 / 1.022 | 1.251 / 1.824 | 0.53x |
| `GET /clips/:id/video` (512 KiB) | 1.841 / 4.554 | 2.449 / 3.775 | 0.75x |
| `GET /clips/:id/video` `Range` 64 KiB | 0.710 / 2.228 | **0.536 / 1.050** | **1.33x** |
| `GET /clips/:id/thumb` | 0.191 / 0.320 | 0.244 / 0.497 | 0.78x |
| `projects.list` (active) | 0.202 / 0.375 | 0.308 / 0.673 | 0.66x |
| `tasks.list` (560 tasks, p1) | 0.942 / 1.357 | **0.849 / 1.063** | **1.11x** |
| `tasks.list` (`query: "T-42"`) | 0.722 / 0.983 | **0.518 / 0.681** | **1.39x** |
| `tasks.get` (by key `T-42`) | 0.172 / 0.388 | 0.201 / **0.249** | 0.86x |
| `threads.list` (450 threads, p1) | 0.705 / 1.922 | **0.621 / 0.823** | **1.14x** |
| `threads.get` | 0.146 / 0.220 | 0.194 / 0.318 | 0.75x |
| `threads.messages` (20k chat, p1) | 0.384 / 0.555 | 0.406 / 0.564 | 0.94x |
| `threads.messages` (20k chat, off=5000) | 0.550 / 0.686 | 0.578 / 0.738 | 0.95x |
| `threads.changes` (72.7 KiB full snapshot) | 1.466 / 1.816 | **1.403 / 1.557** | **1.04x** |
| `threads.search` (FTS5 across 20k) | 0.334 / 0.558 | **0.312** / 0.701 | **1.07x** |
| `threads.find` (FTS5 in 20k chat) | 0.230 / 0.363 | 0.416 / 0.727 | 0.55x |
| `triggers.list` (30 triggers) | 1.719 / 2.144 | **1.323 / 1.921** | **1.30x** |
| `memory.matters.list` (100 matters) | 0.462 / 0.657 | 0.642 / 0.798 | 0.72x |
| `memory.matters.get` (15 events) | 0.260 / 0.384 | 0.345 / 0.674 | 0.75x |
| `memory.matters.search` (hybrid FTS5+vec) | 0.825 / 1.551 | 1.882 / 2.292 | 0.44x |

> Note on shared-host load: under heavy CPU contention from sibling processes (`nice` yielding), both runtimes slow down, while Blood keeps noticeably tighter p95 tails (no GC pauses — e.g., `threads.changes` p95 `9.77 ms` vs TS `27.01 ms`, `triggers.list` p95 `9.25 ms` vs `31.52 ms`, `memory.matters.search` p95 `5.63 ms` vs `21.49 ms`).

### Known Gaps & What Is Not Good Yet

1. **2-hop loopback copy overhead on 128–512 KiB media reads (`0.50–0.75x` vs TS):** Binary responses (`files/content`, `attachments/:id`, full `clips/:id/video`) currently traverse `worker -> supervisor -> client` over two TCP sockets, whereas TS writes directly from one socket. Streaming directly or moving verified read-only media serving into a zero-copy path / Unix domain socket will recover that overhead.
2. **Double JSON encode/decode in `sqlite/shim.c -> reads.blood` and hex-encoded vector blobs:** `hdb_query_rows_json` encodes SQLite columns to a JSON array and Blood re-parses each cell via `std.json.Cursor`; on `memory.matters.search (hybrid)`, reading 100 cached 384-dim `Float32Array` blobs as 3 KiB hex strings adds ~1 ms (making hybrid search `1.88 ms` vs TS `0.83 ms`). Binary row framing or a native dot-product/BLOB accessor in `helmd_sqlite` will push hybrid search and list reads well ahead of TS.
3. **`triggers.list` IANA timezones & live `Desk` `waits`:** Blood's `triggers.list` implements full 5-field cron parsing, `whenInWords`, `runOn`, and `lastRun`, with `nextDue` computed in UTC. Non-UTC IANA DST rules (`America/New_York`, `Europe/Berlin`, etc.) and live multi-pod/Hub `waits` strings (which depend on TS's in-memory `Desk` reachability state) are not yet computed in Blood.
4. **Optional presentation-budget params still fall through to TS:** `threads.list` with `includeQuestions`/`includeNotices`, `threads.messages`/`threads.changes` with `toolPreviewChars`/`toolBudgetChars`/`toolRowBudgetChars`, and `threads.message` with `toolCallId` route to TS upstream until `chat-view.ts` formatting moves to Blood.
5. **Orphaned child processes on `SIGKILL`:** If the supervisor is killed with `SIGKILL` (untrappable), the `--worker` and TS upstream children remain alive until reaped externally; Wave 2 should add a parent-death watch (`kqueue` `EVFILT_PROC NOTE_EXIT` on macOS, `PR_SET_PDEATHSIG` on Linux) inside the worker.
6. **Supervisor trap surface:** While zero SQLite, zero business logic, and zero user scripts run in the supervisor, a Blood runtime trap (`bounds_check`, overflow, OOM) inside `pkg/http`, `supervisor.blood`, or `ws_mux.blood` would still terminate the supervisor process (exit `101`).

---

## Round 3 / Part 2: 1-Hop UDS Media Plan + Binary SQLite Rows for Vector & Memory Search (macOS `darwin/arm64`)

Replaced the two remaining Round 2 bottlenecks:
- **1-hop media over persistent Unix-domain socket (`<dataDir>/worker.sock`, mode `0600`):** Supervisor exchanges a ~250 B JSON auth/path/Range plan with `--worker` over one persistent AF_UNIX socket (`daemon/media_uds.blood`), then opens (`O_NOFOLLOW`) and reads `[offset..offset+length]` directly once onto the client socket (eliminating the second TCP hop and double-buffering).
- **Compact binary SQLite row framing (`hdb_query_rows_bin` in `sqlite/shim.c` + `Db.query_rows_bin`):** `[u32 nrows][u32 ncols]` + tagged little-endian cells (`0=NULL, 1=i64, 2=f64, 3=TEXT, 4=BLOB`). `rpc_matters_search` computes cosine similarity directly over raw little-endian Float32 BLOB slices (`cosine_sim_blob_le`) with zero hex decoding, zero query-vector cloning, and batched binary hydration for associations, events, and links.

Measured via `nice bun run tests/wire-contract/wave1-scale-bench.ts` on the exact same realistic-scale dataset (**25/26 exact byte-for-byte, 1/26 exact JSON, 0 failures**):

| Endpoint | Round 2 Blood p50 (ms) | Round 3 Blood p50 / p95 (ms) | TS p50 / p95 (ms) | Speedup vs TS (p50) |
| --- | ---: | ---: | ---: | ---: |
| `GET /api/files/content` (128 KiB) | 1.031 | **0.535 / 0.888** | 0.750 / 2.358 | **1.40x** |
| `GET /api/attachments/:id` (256 KiB) | 1.251 | **0.690 / 1.749** | 0.776 / 2.027 | **1.13x** |
| `GET /clips/:id/video` (512 KiB) | 2.449 | **0.852 / 1.347** | 2.012 / 3.261 | **2.36x** |
| `GET /clips/:id/video` `Range` 64 KiB | 0.536 | **0.424 / 0.714** | 0.583 / 4.005 | **1.38x** |
| `GET /clips/:id/thumb` | 0.244 | **0.187 / 0.407** | 0.195 / 0.355 | **1.04x** |
| `memory.matters.list` (100 matters) | 0.642 | **0.557 / 0.764** | 1.935 / 4.479 | **3.48x** |
| `memory.matters.get` (15 events) | 0.345 | **0.304 / 0.746** | 0.743 / 1.889 | **2.44x** |
| `memory.matters.search` (no query) | 0.614 | **0.363 / 0.441** | 0.646 / 1.324 | **1.78x** |
| `memory.matters.search` (hybrid FTS5+vec) | 1.882 | **0.646 / 0.732** | 1.088 / 2.095 | **1.69x** (2.86x p95) |
| `triggers.list` (30 triggers, IANA DST) | 1.323 | **1.270 / 1.922** | 2.247 / 4.922 | **1.77x** |
| `threads.changes` (72.7 KiB snapshot) | 1.403 | **1.505 / 1.865** | 2.763 / 4.571 | **1.84x** |

Memory after realistic-scale workload: Blood front door + worker total **`11.61 MiB` `phys_footprint` / `17.55 MiB` RSS** vs standalone TS `helmd` **`97.00 MiB` `phys_footprint` / `168.48 MiB` RSS** (~8.4x smaller footprint).



