# `packages/helmd-blood`

## Standalone Mode (`helmd-blood --alone`) & One-Writer Guarantee

> **Rule: Exactly one process owns and writes to a Helm data folder (`<dataDir>/helm.db` and `pairing.sqlite`).**
> In **`helmd-blood --alone`**, Blood runs **with no TypeScript child process**: Blood is the sole process on the data folder and therefore the sole writer by construction. Mutual exclusion with TypeScript `helmd` (and any second Blood process) is enforced on `<dataDir>/helmd.lock` using SQLite `BEGIN EXCLUSIVE` (identical to `packages/daemon/src/util/data-folder-lock.ts`).
>
> **Zero edits to `packages/core` and `packages/daemon`.** Switching the same data folder back and forth between TypeScript `helmd` and `helmd-blood --alone` works cleanly in both directions (verified across 20 random-order switches in `tests/wire-contract/alone-switchover.ts`).
>
> The earlier front-door proxy mode (Blood front door + TypeScript child) remains frozen as a comparison harness only and is not developed further. See [`WRITER_PLAN.md`](./WRITER_PLAN.md) for the full history and cutover plan.

---

## Auto-Generated Live Scorecard (`bun tests/wire-contract/run.ts alone`)

Probed live against `helmd-blood --alone` by `tests/wire-contract/alone-scorecard.ts` (never hand-maintained; every unimplemented endpoint returns `501 {"error":"not_in_blood_yet"}` / RPC `error.code = "not_in_blood_yet"` after enforcing its auth/scope gate):

- **Total Implemented:** **21 / 38 HTTP & WS routes** | **96 / 222 RPC methods** (**[measured]**)
- **Wire Contract Suite (`alone` target):** **3 / 3 groups PASS in 843 ms** (`16/16` tests, `2,400/2,400` assertions, `18/18` wire snapshots exact, including 2-pod replication through real `packages/hub`) (**[measured]**)

| Area | Routes (done / total) | RPCs (done / total) | Status |
| --- | ---: | ---: | --- |
| `health_settings` | **2 / 2** | — | Complete (`/health`, `/api/health`) |
| `core_rpc` | **1 / 1** | — | Complete (`POST /api/rpc`) |
| `media` | **11 / 11** | **4 / 7** | All HTTP files/attachments/clips + 206 Range + watch HTML + `clips.list/get/update/delete`; missing `clips.transcribe/summarize/publishToHub` |
| `pairing_devices` | **1 / 1** | **10 / 10** | Complete (`POST /api/pair/exchange`, `mesh.ticket.*`, `mesh.devices.*`, `hub.devices.*`, crash-safe main-key rotation) |
| `memory` | — | **13 / 13** | Complete (`memory.matters.*` incl. hybrid FTS5+vector search, `habits.*`, `skills.*`) |
| `core_crud` | — | **35 / 39** | Projects, tasks, threads/messages/edits/links/search/find, agents, runs reads/cancel; missing `board.dispatch`, `run.dispatch`, `runs.continue_here`, `chats.*` |
| `triggers` | — | **3 / 5** | `triggers.list` (IANA TZif DST), `triggers.save`, `triggers.delete`; missing `triggers.draft`, `triggers.runNow` |
| `settings_mesh_hub` | — | **29 / 48** | `system.health`, `quietTime.*`, `runPlacement.*`, `dictation.get/set`, `agents.internal_model.*`, `mesh.status/pods/cursor/sync`, `hub.invite/join/configure/status/test/syncNow`, `connectors.*`, `issues.*`, `activity.*` |
| `updates` | — | **2 / 4** | `system.update_status`, `system.update_config`; missing `system.update_check`, `system.update_apply` |
| `mesh_sync` | **4 / 8** | — | `GET/POST /api/mesh/ops`, `POST /api/mesh/heartbeat`, `GET /api/mesh/update-status` (HMAC-SHA256 signed); missing `update`, `secrets`, `browser/action`, `mcp/proxy` |
| `ws_events` | **2 / 4** | — | Native `/ws` & `/ws/events` (single `std.sys.Poller` thread, monotonic `seq`, 5,000-frame `sinceSeq` replay ring, WS RPC); missing `/ws/chrome-ext`, `/ws/desktop` |
| `apps_automations` | — | **0 / 47** | Not started (Wave 4 — Wasm sandbox) |
| `agents_connectors_other` | — | **0 / 49** | Not started (Wave 3/5 — `AgentRuntime`, MCP/CLI/ACP/browser/secrets/Slack/GitHub) |
| `desktop_apps` | **0 / 5** | — | Not started (`/app`, `/app/*`, `/api/desktop/*`) |
| `agents_mcp_proxy` | **0 / 3** | — | Not started (`/mcp`, `/api/mcp/oauth/callback`, `/api/internal/antigravity-proxy/*`) |
| `android_events` | **0 / 2** | — | Not started (`/api/events/android*`) |
| `other` | **0 / 1** | — | Not started (`/v1/debug/chat`) |

---

## Measured Performance & Memory (`helmd-blood --alone` vs TypeScript `helmd`, macOS arm64)

All numbers below are **[measured]** on macOS (`darwin/arm64`) with identical throwaway databases via `tests/wire-contract/alone-bench.ts`:

| Metric | `helmd-blood --alone` | Standalone TS `helmd` (Bun) | Ratio |
| --- | ---: | ---: | ---: |
| **Binary size on disk** | **6.4 MiB** (single native binary) | **~67+ MiB** (Bun runtime + JS) | **~10x smaller** |
| **Startup to `/health` 200 (median of 5)** | **51.4 ms** (min `51.1 ms`) | **257.1 ms** (min `255.4 ms`) | **5.0x faster** |
| **Idle `phys_footprint` / RSS** | **4.94 MiB / 8.69 MiB** | **69.0 MiB / 110.84 MiB** | **14.0x / 12.8x smaller** |
| **Post-workload `phys_footprint` / RSS** | **6.75 MiB / 10.75 MiB** | **226.0 MiB / 361.73 MiB** | **33.5x / 33.6x smaller** |
| **`projects.create` write (p50 / p95)** | **0.474 ms / 0.570 ms** | **0.419 ms / 0.685 ms** | **1.2x lower p95** |
| **`tasks.create` write (p50 / p95)** | **0.582 ms / 0.755 ms** | **0.594 ms / 1.558 ms** | **2.1x lower p95** |
| **`threads.send` write (p50 / p95)** | **0.569 ms / 0.640 ms** | **0.750 ms / 3.524 ms** | **5.5x lower p95** |
| **`quietTime.set` write (p50 / p95)** | **0.289 ms / 0.366 ms** | **0.355 ms / 0.485 ms** | **1.3x faster** |
| **Streamed answer: 200 rapid `threads.editMessage` writes** | **94.9 ms total** (`0.447 ms` p50, `0.595 ms` p95, **2,107 edits/s**) | **2,107.5 ms total** (`10.629 ms` p50, `19.002 ms` p95, **95 edits/s**) | **22.2x faster** |

---

## What Is Not Good Yet (Honest Gaps)

1. **No agent execution, triggers clock, or Wasm app/automation runner yet:** `126 / 222` RPCs and `17 / 38` routes still return `not_in_blood_yet` (all agent turns, continuity handover, scheduled trigger firing, browser bridge, Slack/GitHub connectors, dictation audio, updater apply, and Wasm scripts).
2. **Hub sync is on-demand (`hub.syncNow`), not a background timer yet:** `--alone` pulls/pushes ops cleanly on `hub.syncNow` (and via direct peer `/api/mesh/ops`), but does not yet run a periodic background sync loop, attachment blob sync to Hub, or Hub webhook event polling.
3. **No in-process trap isolation in `--alone`:** In `--alone`, HTTP + SQLite + `/ws` run in one OS process (`Mutex<Option<AloneState>>`). A Blood runtime panic/trap would terminate the daemon (relying on launchd/desktop supervisor restart), unlike the older two-process supervisor+worker front door. Adding a thin supervisor restart wrapper around `--alone` is straightforward once more subsystems move in.
4. **Serialized write/read mutex in `--alone`:** `AloneState` currently wraps the single `OpLogEngine` handle behind a coarse `Mutex<Option<AloneState>>`, so a slow read (e.g. hybrid vector search over thousands of matters) temporarily blocks concurrent writes until it finishes. Opening a separate read-only SQLite pool for pure read RPCs will remove that contention.
5. **macOS-only Gate D measurements:** Round 4 benchmarks and 1,000-kill stress runs were measured on macOS `darwin/arm64`; Linux `RssAnon` and Windows behavior are not re-verified in Round 4.
6. **Hub API key storage in `--alone`:** `--alone` currently stores the Hub device key in local `settings` (`local.hub.apiKey`, which is excluded from replication by the `local.` prefix) rather than the full encrypted `SecretStore` (`secrets.sqlite` + Keychain/master key). That must migrate to the native Blood `SecretStore` in Wave 3.

---

## Verification Commands

- **Wire contract suite + live scorecard (`alone` target):** `bun tests/wire-contract/run.ts alone`
- **Gate A (20 bidirectional `TS <-> Blood` switches + `helmd.lock`):** `bun run tests/wire-contract/alone-switchover.ts`
- **Gate B (1,000 random `SIGKILL` kills + real `packages/hub` sync):** `bun run tests/wire-contract/alone-kill-1000.ts`
- **Gate C (`v0.2.26` & `v0.2.27` 20k-message migrations + mid-migration `SIGKILL`):** `bun run tests/wire-contract/alone-migrations.ts`
- **Gate D (macOS startup, memory, write & streamed-answer benchmarks):** `bun run tests/wire-contract/alone-bench.ts`
- **Op-log differential proof (`helmd_oplog` vs TS `OpLogEngine`):** `bun run tests/wire-contract/oplog-engine-diff.ts`
