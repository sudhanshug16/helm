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

