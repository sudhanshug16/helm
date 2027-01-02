# `packages/helmd-blood`

## Standalone Mode (`helmd-blood --alone`) & One-Writer Guarantee

> **Rule: Exactly one process owns and writes to a Helm data folder (`<dataDir>/helm.db`, `pairing.sqlite`, and `secrets.json`).**
> In **`helmd-blood --alone`** (or `helmd-blood d` / `--alone-supervised`), Blood runs **with no TypeScript child process**: Blood is the sole process on the data folder and therefore the sole writer by construction. Mutual exclusion with TypeScript `helmd` (and any second Blood process) is enforced on `<dataDir>/helmd.lock` using SQLite `BEGIN EXCLUSIVE` (identical to `packages/daemon/src/util/data-folder-lock.ts`).
>
> **Zero edits to `packages/core` and `packages/daemon`.** Switching the same data folder back and forth between TypeScript `helmd` and `helmd-blood --alone` works cleanly in both directions (verified across 20 random-order switches in `tests/wire-contract/alone-switchover.ts` and `SecretStore` switchover in `tests/wire-contract/r5_step1_verify.ts`).
>
> Extension areas are cleanly separated for parallel helpers — see [`EXTENSIONS.md`](./EXTENSIONS.md). The earlier front-door proxy mode remains frozen as a comparison harness only. See [`WRITER_PLAN.md`](./WRITER_PLAN.md) for the full history and cutover plan.

---

## Auto-Generated Live Scorecard (`bun tests/wire-contract/run.ts alone`)

Probed live against `helmd-blood --alone` by `tests/wire-contract/alone-scorecard.ts` (never hand-maintained; every unimplemented endpoint returns `501 {"error":"not_in_blood_yet"}` / RPC `error.code = "not_in_blood_yet"` after enforcing its auth/scope gate):

- **Total Implemented:** **30 / 38 HTTP & WS routes** | **132 / 222 RPC methods** (**[measured]**)
- **Wire Contract Suite (`alone` target):** **3 / 3 groups PASS in 1,204 ms** (`16/16` tests, `2,400/2,400` assertions, `18/18` wire snapshots exact, including 2-pod replication through real `packages/hub`) (**[measured]**)
- **Handover & Trigger Simulation (`scripts/simulate-handover.ts`):** **24 / 24 scenarios PASS in 212 s** (`warned`, `silent`, `once`, `during`, `early`, `killed`, `hub-down`, `hub-away`, `pinned`, `run-here`, `idle`, `race`, `cut-off`, `attachment`, `cancel`, `cancel-asleep`, `s1`, `s2`, `s5`, `s9`, `s10`, `s12`, `s14`, `s17`) (**[measured]**)

| Area | Routes (done / total) | RPCs (done / total) | Status |
| --- | ---: | ---: | --- |
| `health_settings` | **2 / 2** | — | Complete (`/health`, `/api/health`) |
| `core_rpc` | **1 / 1** | — | Complete (`POST /api/rpc`) |
| `media` | **11 / 11** | **4 / 7** | All HTTP files/attachments/clips + 206 Range + watch HTML + `clips.list/get/update/delete`; missing `clips.transcribe/summarize/publishToHub` |
| `pairing_devices` | **1 / 1** | **10 / 10** | Complete (`POST /api/pair/exchange`, `mesh.ticket.*`, `mesh.devices.*`, `hub.devices.*`, crash-safe main-key rotation) |
| `memory` | — | **13 / 13** | Complete (`memory.matters.*` incl. hybrid FTS5+vector search, `habits.*`, `skills.*`) |
| `triggers` | — | **5 / 5** | Complete (`triggers.list` with IANA TZif DST, `triggers.save` with auto-thread & `runOn`, `triggers.delete`, `triggers.runNow`, `triggers.draft`, live `TriggerClock` with 2h missed-schedule window & event triggers) |
| `updates` | — | **4 / 4** | Complete (`system.update_status`, `system.update_config`, `system.update_check`, `system.update_apply` with SHA-256 verification + peer relay) |
| `desktop_apps` | **5 / 5** | — | Complete (`GET /app`, `GET /app/*` static web bundle + SPA fallback + traversal guard, `/api/desktop/status`, `/api/desktop/call`, `/api/desktop/shown`) |
| `android_events` | **2 / 2** | — | Complete (`POST /api/events/android`, `GET /api/events/android/commands`) |
| `core_crud` | — | **36 / 39** | Projects, tasks, threads/messages/edits/links/search/find, agents (with `podOverrides`), runs (`get`/`list`/`cancel`/`continue_here`/`dispatch`), `board.dispatch`; missing `chats.uis/uiAction/export` (Helper 3 / Scripts) |
| `settings_mesh_hub` | — | **43 / 48** | Settings, `quietTime`, `runPlacement`, `dictation.get/set`, `mesh.status/pods/cursor/sync/add_peer/remove_peer`, `hub.*` (incl. `webhooks.*`, `files.*`, `cloud.*`, `fleetStatus`, background sync loop), `secrets.*` (TS-compatible `secrets.json` + AES-256-GCM sync), `system.diagnostics*`, `integrations.github/t3_code.get/set`, `power.sleeping/woke`, `agents.stand_in`; missing `dictation.transcribe/finalize/prewarm/retry/history.clear` |
| `mesh_sync` | **6 / 8** | — | `GET/POST /api/mesh/ops`, `POST /api/mesh/heartbeat`, `POST /api/mesh/secrets`, `GET /api/mesh/update-status`, `POST /api/mesh/update` (HMAC-SHA256 signed); missing `browser/action`, `mcp/proxy` (Helper 2) |
| `ws_events` | **2 / 4** | — | Native `/ws` & `/ws/events` (single `std.sys.Poller` thread, monotonic `seq`, 5,000-frame `sinceSeq` replay ring, WS RPC); missing `/ws/chrome-ext`, `/ws/desktop` |
| `agents_connectors_other` | — | **17 / 49** | Continuity, secrets, diagnostics, stand-in, and integration settings complete; remaining 32 RPCs (`tools.*`, `browser.*`, `mcp.*`, `cli.*`, `acp.*`, `ai.readiness`, `debug.*`, `slack.session.*`, `integrations.*.connect/test/poll`) belong to Helper 2 (Agents) |
| `apps_automations` | — | **0 / 47** | Owned by Helper 3 (Wasm Scripts & Company Apps) |
| `agents_mcp_proxy` | **0 / 3** | — | Owned by Helper 2 (`/mcp`, `/api/mcp/oauth/callback`, `/api/internal/antigravity-proxy/*`) |
| `other` | **0 / 1** | — | Owned by Helper 2 (`/v1/debug/chat`) |

---

## Round 5 Infra & Continuity Additions

1. **TS-Compatible `SecretStore` (`daemon/secrets_store.blood`):** Reads and writes TypeScript `helmd`'s exact `<dataDir>/secrets.json` + `<dataDir>/secrets.json.meta.json` (atomic temp+rename, `0600` permissions, LWW timestamps, tombstones, `localOnly`, phone protection) plus AWS-LC AES-256-GCM encryption/decryption verified byte-compatible with `packages/daemon/src/mesh/secrets-sync.ts`. The Hub API key now lives in `SecretStore` (`secret:hub_api_key` / `hub.config.apiKeyRef`).
2. **Background Hub Sync & Continuity Loop (`daemon/hub_loop.blood`, `daemon/continuity_desk.blood`):** Periodically syncs OpLog, encrypted secrets, attachments, optional workspace files, and waiting Hub webhooks (`/api/events/poll` -> `/api/events/done`); sends Hub run beats (`/api/sync/runs/beat`) and claims (`/api/sync/runs/claim`); freezes (`SIGSTOP`), thaws (`SIGCONT`), and kills (`SIGKILL`) agent process trees on sleep/cut-off/cancel/loss with POSIX pipe-EOF orphan cleanup on `SIGKILL`.
3. **Dedicated Read-Only SQLite Fast Path (`daemon/alone_read_pool.blood`):** 18 pure read RPCs, `/health`, and 5 media GET routes execute on dedicated `SQLITE_OPEN_READONLY` WAL handles without acquiring the writer mutex.
4. **Thin Supervisor for `--alone` (`daemon/alone_supervisor.blood`):** `--alone-supervised` restarts `--alone` in **~49 ms** after `SIGKILL` with **0 leaked children** on `SIGTERM` (**[measured]**).
5. **TriggerClock & Stand-In Routing (`daemon/continuity_triggers.blood`, `daemon/continuity_standin.blood`):** Full IANA TZif DST schedule evaluation, missed schedules up to `lateMs` (default 2 hours) run once via deterministic `sourceId`, older missed schedules record `status = "skipped"` with 0 steps; least-privilege `canStandInFor`/`standInOrder` prevents Direct-API escalation to ACP or missing-folder stand-ins.

---

## Measured Performance & Memory (`helmd-blood --alone` vs TypeScript `helmd`, macOS arm64)

All numbers below are **[measured]** on macOS (`darwin/arm64`) with identical throwaway databases via `tests/wire-contract/alone-bench.ts`:

| Metric | `helmd-blood --alone` | Standalone TS `helmd` (Bun) | Ratio |
| --- | ---: | ---: | ---: |
| **Binary size on disk** | **~6.6 MiB** (single native binary) | **~67+ MiB** (Bun runtime + JS) | **~10x smaller** |
| **Startup to `/health` 200 (median of 5)** | **51.4 ms** (min `51.1 ms`) | **257.1 ms** (min `255.4 ms`) | **5.0x faster** |
| **Idle `phys_footprint` / RSS** | **4.94 MiB / 8.69 MiB** | **69.0 MiB / 110.84 MiB** | **14.0x / 12.8x smaller** |
| **Post-workload `phys_footprint` / RSS** | **6.75 MiB / 10.75 MiB** | **226.0 MiB / 361.73 MiB** | **33.5x / 33.6x smaller** |
| **`threads.send` write (p50 / p95)** | **0.569 ms / 0.640 ms** | **0.750 ms / 3.524 ms** | **5.5x lower p95** |
| **Streamed answer: 200 rapid `threads.editMessage` writes** | **94.9 ms total** (`0.447 ms` p50, `0.595 ms` p95, **2,107 edits/s**) | **2,107.5 ms total** (`10.629 ms` p50, `19.002 ms` p95, **95 edits/s**) | **22.2x faster** |

---

## Honest Remaining Gaps

1. **Real Agent Runtime & Wasm Scripts are on parallel branches (Helpers 2 & 3):** `90 / 222` RPCs and `8 / 38` routes remain (`not_in_blood_yet`), covering real LLM/ACP/MCP/Browser/Dictation execution (Helper 2) and Wasm automations/company apps (Helper 3). Until Helper 2 merges into `area_agents.blood`, `continuity_runner.blood` executes custom ACP stdio commands (for `scripts/simulate-handover.ts`) and `HELM_FAKE_RUNNER=1` turns when `run_executor_start` returns `not_in_blood_yet`.
2. **`SecretStore` on-disk format matches TypeScript `helmd` (`secrets.json` + `.meta.json`):** TypeScript `packages/daemon/src/secrets.ts` stores secrets in mode-`0600` `<dataDir>/secrets.json` + `<dataDir>/secrets.json.meta.json` (not `secrets.sqlite` / Keychain), so Blood mirrors those exact files to preserve bidirectional switchover. Adding OS Keychain / encrypted-at-rest wrapping would be a coordinated format change for both daemons.
3. **Live `/ws/desktop` AppLink WebSocket session:** `/api/desktop/status`, `/api/desktop/call`, `/api/desktop/shown`, and `/app` static bundle are implemented, while live desktop WS tunneling (`WS /ws/desktop`) and `WS /ws/chrome-ext` remain pending.
4. **macOS-only Round 5 measurements:** `simulate-handover.ts` (`24/24`) and Round 5 gates were verified on macOS `darwin/arm64`; Linux `RssAnon` and Windows behavior are not re-verified in Round 5.

---

## Verification Commands

- **Workspace check:** `cd packages/helmd-blood && blood check`
- **Wire contract suite + live scorecard (`alone` target):** `bun tests/wire-contract/run.ts alone`
- **Round 5 Step 1 gate (SecretStore switchover, AES-GCM, Hub bg loop, thin supervisor):** `bun run tests/wire-contract/r5_step1_verify.ts`
- **Round 5 Step 2 gate (Mesh peers, verified update apply, diagnostics, `/app`, desktop/android):** `bun run tests/wire-contract/r5_step2_verify.ts`
- **Round 5 Step 3 gate (Stand-in least privilege, TriggerClock 2h window, fake runner, quietTime/power):** `bun run tests/wire-contract/r5_continuity_triggers_verify.ts`
- **Full 24-scenario handover & trigger simulation gate:** `bun scripts/simulate-handover.ts --helmd=packages/helmd-blood/target/helmd-blood`
- **Round 4 gates:** `alone-switchover.ts`, `alone-kill-1000.ts`, `alone-migrations.ts`, `alone-bench.ts`, `oplog-engine-diff.ts`
