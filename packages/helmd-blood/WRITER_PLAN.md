# Standalone Cutover Plan (`helmd-blood --alone`, Zero TS Seams)

## Architectural Decision (Round 4 Pivot)

An initial Round 4 audit showed that bridging TypeScript `helmd` into a separate Blood `--writer` process required **4 deep seams** across production TypeScript code (`HelmDatabase`, `OpLogEngine`, `PairingStore`, `EventHub`), introducing cross-process read-your-own-writes transactions and throwaway scaffolding for a few megabytes of transitional savings.

**Owner decision: Zero seams in TypeScript; zero edits to `packages/core` and `packages/daemon`.**
Instead of a hybrid split-writer bridge, `helmd-blood` stands completely alone via **`helmd-blood --alone`**:

- **One process, one writer by construction:** `helmd-blood --alone` spawns **no TypeScript child**. It acquires `<dataDir>/helmd.lock` (`PRAGMA busy_timeout = 10000; BEGIN EXCLUSIVE`, identical to `packages/daemon/src/util/data-folder-lock.ts`), so Blood and TypeScript can never open the same data folder at the same time — while switching the same data folder back and forth between TypeScript `helmd` and `helmd-blood --alone` works cleanly in both directions with zero migration and zero data loss.
- **No guessing on unfinished surface:** Every route and RPC not yet ported returns one explicit error (`501 {"error":"not_in_blood_yet"}` / RPC `error.code = "not_in_blood_yet"`), while still enforcing the complete auth/scope matrix (`owner`, `computer`, `phone`, `agent`, `no_key`) across all 38 HTTP/WS routes and 222 RPCs.
- **Legacy front-door mode frozen:** The earlier proxy mode (`helmd-blood --bun ...` with TS child) stays untouched strictly as a comparison tool and is not developed further.

---

## Completed Milestones

### Half 1 (Round 3 — Standalone Op-Log Engine)
Built and differentially verified `packages/helmd-blood/oplog/` (`helmd_oplog`):
- Canonical JSON, HLC + 16-bit overflow rollover, `RunClock`/`mergeRun`, SHA-256 hash chain (AWS-LC), `BEGIN IMMEDIATE` + nested `SAVEPOINT`, `commit`, `applyRemoteOps` (including Release-28 self-authored settings rules, `canonicalizeRoleRefs`, `withoutApprovals`, 8-pass `reprojectPending`), `verifyChain`, `getCursor`, `exportPage`.
- **0 diffs** vs TypeScript `OpLogEngine` across 500 canonical cases, 11,000 op commits/replays, 240 run-move permutations, 177 UTF-8 pages, and 5,070 shuffled fuzz + 60 adversarial ops.

### Half 2 (Round 4 — `helmd-blood --alone`)
Wired `helmd_oplog` and every core daemon subsystem directly into **`helmd-blood --alone`**:
1. **Storage & Startup (`oplog/migrations.blood`, `oplog/search_index.blood`, `daemon/alone.blood`):**
   - `<dataDir>/helmd.lock` mutual-exclusion lock (verified bidirectional with TS `helmd`).
   - Atomic Schema `0..27` SQLite migrations (exact verbatim SQL from `packages/core/src/db/schema.ts`).
   - Live pod-local `message_search` FTS5 index maintenance (`index_message_row`, `delete_from_search_index`, chunked 2,000-row startup backfill).
   - `<dataDir>/credentials.json` atomic `tmp` + `rename` creation/reload + crash-safe main-key rotation.
   - `<dataDir>/pairing.sqlite` init + 6 `ALTER TABLE` upgrades matching `packages/daemon/src/mesh/pairing.ts`.
   - Canonical default Helm agent (`agt_00000000000000000000000001`) + `role_main` thread seeding on empty DBs.
2. **Native `/ws` EventHub (`daemon/alone_ws.blood`):**
   - Pure-Blood RFC 6455 WebSocket server running on a single `std.sys.Poller` (kqueue/epoll) thread.
   - Single monotonic `seq`, durable 5,000-frame `sinceSeq` + topic replay ring (replaying missed durable events in strict ascending `seq` order followed by the `message.live` snapshot, matching TS wire order), WS RPC (`kind: "rpc"`), and immediate `disconnect_device` / `disconnect_token` on revocation or key rotation.
3. **Full Core CRUD, Memory, Media, Pairing, Triggers, Settings, Updates, Mesh & Hub Sync (`daemon/alone_*.blood`):**
   - Projects, tasks (with `T-<n>` keys, `shipped_at`, breadcrumbs/comments), threads/messages/edits/links/bulk/search/find, agents, runs reads/cancel, connectors, issues, activity.
   - Memory matters (`create`/`update` with optimistic `lockVersion`/`archive` + `matter_events` + `matter_event_links` + hybrid FTS5/vector search), habits, skills.
   - Media HTTP writes (`files/mkdir`, `PUT files/content`, `DELETE files/entry`, multipart `attachments/upload`, multipart `clips/upload`, `GET /clips/:id` watch HTML, `206 Range` video, `clips.*` CRUD).
   - Pairing & device lifecycle (`mesh.ticket.*`, `POST /api/pair/exchange` with `BEGIN IMMEDIATE` single-use redemption + Origin/Content-Type gates, `mesh.devices.list/rename/remove`, phone self-only rules, legacy full-access main-key rotation).
   - Triggers CRUD (`triggers.save`/`list`/`delete` with RFC 8536 IANA TZif DST `nextDue` & `whenInWords`).
   - Settings & updates (`quietTime.get/set` with IANA TZ validation + `quiet_time.changed` WS event, `runPlacement.get/set`, `dictation.get/set`, `agents.internal_model.get/set`, `system.update_status/config`).
   - Direct mesh HTTP endpoints (`GET/POST /api/mesh/ops`, `POST /api/mesh/heartbeat`, `GET /api/mesh/update-status` with HMAC-SHA256 `x-helm-signature`) and native Blood Hub client (`hub.invite/join/configure/status/test/syncNow`, `hub.devices.list/invite/rename/signOut`) speaking directly to real `packages/hub`.

---

## Round 4 Gate Results (All Green, Measured)

| Gate | Script | Result |
| --- | --- | --- |
| **Wire Contract Suite (`alone` target)** | `bun tests/wire-contract/run.ts alone` | **3/3 groups PASS in 843 ms** (`16/16` tests, `2,400/2,400` assertions, `18/18` wire snapshots exact, incl. 2 Blood pods syncing through real `packages/hub`). Auto-generated scorecard: **21/38 routes, 96/222 RPCs**. |
| **Gate A: Bidirectional Switchover** | `bun run tests/wire-contract/alone-switchover.ts` | **PASS** — 20 random-order `TS <-> Blood --alone` switches on the same `dataDir` (`287` interleaved ops, `chainOk: true`, `0` broken links, `integrity: ok`, all projects/tasks/threads+FTS5/matters+search/triggers/paired phones verified on every switch). `helmd.lock` mutual exclusion verified `blood->blood`, `blood->ts`, `ts->blood`. |
| **Gate B: 1,000 Random `SIGKILL` Kills + Real Hub** | `bun run tests/wire-contract/alone-kill-1000.ts` | **PASS in 59.5 s** — Phase 1 (`blood+blood`): `500` kills (`31` simultaneous, `185` mid-flight) in `7.9 s`, `0` lost acks, `849/849` exact convergence, `chainOk: true/true`, `0` WS dupes/gaps. Phase 2 (`blood+ts`): `500` kills (`454` Blood + `46` TS, `35` simultaneous, `175` mid-flight) in `50.3 s`, `0` lost acks, `852/852` exact convergence, `chainOk: true/true`, `0` WS dupes/gaps. |
| **Gate C: Real `v0.2.26` & `v0.2.27` Migrations (20k msgs + mid-migration `SIGKILL`)** | `bun run tests/wire-contract/alone-migrations.ts` | **PASS** — Both tags migrated `26 -> 27` after 10 staggered mid-migration `SIGKILL`s each; clean recovery in `263 ms` (`v0.2.26`) / `282 ms` (`v0.2.27`); `73/73` table parity with TS; `20,000/20,000` messages + `20,000` FTS5 rows intact; `integrity: ok`, `chainOk: true`; early/middle/late needles verified over live `threads.search` & `threads.find`. |
| **Gate D: Benchmarks (macOS arm64)** | `bun run tests/wire-contract/alone-bench.ts` | Blood `--alone` vs TS `helmd`: startup **51.4 ms vs 257.1 ms** (`5.0x` faster); idle memory **4.94 MB vs 69.0 MB** `phys_footprint` (`14.0x` smaller); post-workload memory **6.75 MB vs 226.0 MB** `phys_footprint` (`33.5x` smaller); 200-edit streamed answer **94.9 ms (0.447 ms p50) vs 2,107.5 ms (10.63 ms p50)** (`22.2x` faster). |

---

## Remaining Waves Before Shipping `helmd-blood --alone`

1. **Wave 3 — Agent Runtime & Continuity:** `AgentRuntime` (`codex app-server`, `claude` stream-json, ACP, direct TLS LLM streaming), `Desk` run placement/handover, trigger cron firing clock, secrets store/prompts.
2. **Wave 4 — Automations & App Scripts (Wasm):** Host-only `ctx` Wasm sandbox for Blood-authored automations & company apps (`apps.*`, `company.*`, `automations.*`).
3. **Wave 5 — Tail Integrations & Desktop/App Surface:** Slack/GitHub connectors, Ardia/CDP browser bridge, dictation audio/transcription, GitHub release updater (`update_check`/`update_apply`), MCP/OAuth/Antigravity proxies, `/app` static bundle & `/ws/desktop` + `/ws/chrome-ext`.
4. **Cutover:** Switch desktop app & release packaging to `helmd-blood --alone` and drop the Bun runtime (`~67 MiB` on disk, `~69–226 MiB` RAM).
