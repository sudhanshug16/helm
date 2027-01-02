# `packages/helmd-blood`

## One-Writer Rule (Read First)

> **Rule: Exactly one process writes to `helm.db` (`op_log`, `sync_entity_state`, and every synced table).**
> While TypeScript `helmd` still owns any table or event listener, **TypeScript is the sole writer**, and Blood forwards every mutating RPC/HTTP request to TypeScript over loopback (`127.0.0.1`). Blood opens `helm.db` and `pairing.sqlite` **read-only** (`SQLITE_OPEN_READONLY`) for live requests until the entire writer moves in one atomic cutover (see [`WRITER_PLAN.md`](./WRITER_PLAN.md)).

### Why two-process writes were disproved (code audit + 5,000-write stress proof)

Auditing `packages/core/src` and `packages/daemon/src` and running `tests/wire-contract/writer-safety-stress.ts` (5,000 concurrent writes across `quietTime.set` + `projects.update` with mid-flight worker restarts) proved that appending to `op_log` from both Blood and TypeScript is **unsafe**:

1. **In-memory HLC state in TypeScript (`packages/core/src/oplog/sync.ts`):** `OpLogEngine.hlcState` is loaded once from `SELECT MAX(hlc) FROM op_log` at startup and ticked only in memory. Under dual-process writes, TypeScript missed Blood's same-millisecond HLC increments (**8 HLC monotonicity regressions** measured in 5,000 writes).
2. **`BEGIN DEFERRED` lock-upgrade races (`packages/core/src/db/database.ts`):** `HelmDatabase.tx()` uses SQLite `DEFERRED` transactions, so upgrading `SHARED -> RESERVED` on `INSERT INTO op_log` immediately raises `SQLITE_BUSY` without honoring `busy_timeout`, and concurrent `last_op` reads collide on `UNIQUE(pod_id, pod_seq)` (**211 failed writes** measured in 5,000 concurrent writes).
3. **Silent loss of `/ws` broadcasts and daemon reactions:** Direct Blood writes bypassed `quiet_time.changed` on `/ws` (**0 / 2,387** delivered), `Desk.onOp` (`runPlacement.set` nudges + 500 ms Hub sync), `updates.configChanged()`, replicated device revocations, and `automations` mesh reconcile.

With the **One-Writer Rule** enforced: **0 write errors, 0 HLC regressions, 0 hash/seq breaks, 100% `/ws` delivery, and 100% two-pod Hub convergence.**

---

## Honest Inventory: What Is in Blood Today vs. What Is Not

Current workspace size (**measured**): **12,239 lines** (`daemon/`: 8,413 Blood; `oplog/`: 2,544 Blood; `protocol/`: 246 Blood; `sqlite/`: 249 Blood + 761 C shim wrapping bundled SQLite `3.49.1` amalgamation). Zero C in `daemon/`, `oplog/`, or `protocol/`.

### In Blood Today (Live in `helmd-blood`, Verified Under Wire Contract Suite)

| Area | What Runs in Blood Today | Parity / Coverage |
| --- | --- | --- |
| **Front-door supervisor & HTTP/1.1** | `daemon/main.blood`, `daemon/supervisor.blood` (`http.BoundServer` + `http.PipeLane.Live` keep-alive pool). RFC 9110/9112 strict framing (rejects duplicate/conflicting `Content-Length`, `CL+TE`, `obs-fold`, 64 KiB head -> `431`, slow client -> `408`; supports byte-by-byte heads, pipelining, chunked uploads). | 12/12 adversarial hardening tests pass (**measured**). |
| **WebSocket mux (`/ws*`)** | `daemon/ws_mux.blood`: single `std.sys.Poller` (kqueue/epoll) thread multiplexes all upgraded `/ws`, `/ws/events`, `/ws/chrome-ext`, `/ws/desktop` tunnels to TS upstream. | 300 open `/ws` connections use **2 OS threads total** (**measured**). |
| **Process isolation & watchdog** | `--worker` child process isolates Blood runtime traps (`exit 101`); supervisor respawns dead worker in **3.6–5.6 ms** (**measured**) without dropping `/ws`. Parent-death watchdog (`kqueue` `EVFILT_PROC` on macOS, `PR_SET_PDEATHSIG` on Linux, stdin-EOF preload for Bun child) terminates all children in **~11 ms** on supervisor `SIGKILL` (**measured**). | 5/5 & 10/10 trap tests + `SIGKILL` test pass (**measured**). |
| **Auth & live key rotation** | `daemon/auth.blood`: constant-time bearer/query token auth (`owner`, `computer`, `phone`, `agent`), loopback-origin rules, paired device lookup in `pairing.sqlite`, live reload of `credentials.json` on main-key rotation (Schema 27 / 0.2.28). | 2,315/2,315 access-matrix assertions pass across all 39 routes × 214 RPCs (**measured**). |
| **HTTP media & health reads (7 / 39 routes)** | Unauthenticated `GET /health` & `/api/health`; `GET /api/files/list`; and 1-hop UDS-planned (`<dataDir>/worker.sock`, mode `0600`) binary reads for `GET /api/files/content`, `GET /api/attachments/:id`, `GET /clips/:id/video` (incl. `206 Range` / `416`), `GET /clips/:id/thumb`. | **1.04x–2.36x faster** than TS at p50; exact byte-for-byte parity (**measured**). |
| **Core, memory & trigger read RPCs (17 / 214 RPCs)** | `system.health`, `quietTime.get`, `runPlacement.get`, `projects.list`, `tasks.list`, `tasks.get`, `threads.list` (incl. `includeQuestions`, `includeNotices`), `threads.get`, `threads.messages`/`message`/`changes` (incl. `toolPreviewChars`, `toolBudgetChars`, `toolRowBudgetChars`, `toolCallId`), `threads.search`, `threads.find`, `memory.matters.list`/`get`/`search` (binary SQLite rows + zero-copy Float32 BLOB cosine similarity + FTS5 BM25), `triggers.list` (pure-Blood RFC 8536 IANA TZif DST `nextDue` + live `waits`). | **25/26 exact byte-for-byte, 1/26 exact JSON** at realistic scale (450 threads, 560 tasks, 20k-message chat); 5,040/5,040 IANA DST cases exact to 1 ms; hybrid vector search **1.69x faster** than TS (**measured**). |
| **Standalone Op-Log Engine library (NOT live yet)** | `oplog/` (`helmd_oplog`, `1.7 MiB` standalone binary): HLC + overflow rollover, `RunClock`/`mergeRun`, recursive UTF-16-ordered `canonicalJson`, SHA-256 hash chain, `BEGIN IMMEDIATE` + nested `SAVEPOINT`, `commit`, `applyRemoteOps` (incl. Release-28 self-authored settings rules, `canonicalizeRoleRefs`, `withoutApprovals`, 8-pass `reprojectPending`), `verifyChain`, skip-scan `getCursor`, `countOpsSince`, UTF-8 byte-capped `exportPage`. | **0 diffs** vs TS `OpLogEngine` across 500 canonical cases, 5,000 TS→Blood + 5,000 Blood→TS + 1,000 local commits, 240 run-move permutations, 177 UTF-8 pages, and 5,070 shuffled fuzz + 60 adversarial ops (**measured**). Writes **only** to throwaway test DBs in Round 3. |

### NOT in Blood Yet (Still Forwarded to TypeScript `helmd`)

- **All live writes & 197 / 214 RPCs:** Every mutating RPC and HTTP write (`POST`/`PUT`/`PATCH`/`DELETE` across settings, projects, threads, messages, tasks, matters, triggers, files, clips, attachments, apps, skills, habits, pairing, device rename/revoke) still proxies to TypeScript under the One-Writer Rule.
- **32 / 39 HTTP/WS routes:** Authenticated `/health` (live harness/Hub status), pairing endpoints, file/clip/attachment uploads & deletes, clip watch HTML, OAuth callback, MCP proxy, Antigravity proxy, app/sandbox routes, and the server-side logic behind `/ws`, `/ws/events`, `/ws/chrome-ext`, `/ws/desktop`.
- **`/ws` EventHub & `sinceSeq` replay ring:** Live event fan-out, client subscriptions, and disconnect/reconnect sequence replay still live in TypeScript.
- **SQLite schema migrations (`PRAGMA user_version` 1..27+):** Still run by TypeScript `HelmDatabase.migrate()`.
- **Pod-local `message_search_fts` live indexing:** Triggered by TS `afterProjection` on message/chat-UI ops.
- **Mesh / Hub replication client & `Desk` continuity engine:** Op push/pull loop over Hub/Tailscale, peer liveness, run placement & handover (`packages/daemon/src/continuity/`).
- **Agent runtime & harness runners (`packages/daemon/src/agents/`):** `codex app-server`, `claude` CLI stream-json, ACP fallback, direct LLM API streaming, secret prompts, token/cost accounting.
- **Trigger clock scheduler & background jobs:** Cron firing loop, missed-run catchup, memory synthesis/embedding refresh.
- **Automations & App scripts (WebAssembly sandbox):** Compiling/running Blood-authored scripts as Wasm with host-only `ctx` imports (decided in research phase; not built yet).
- **Connectors, browser bridge, voice/dictation, updater:** Slack/GitHub connectors, Ardia/CDP browser bridge, Whisper/dictation, GitHub release downloader & installer.

---

## Migration Order & Honest Memory / Binary Size Impact

> **Important honesty note:** As long as the TypeScript `helmd` child process (running on Bun) is still spawned behind `helmd-blood`, **total memory and shipped bundle size do NOT shrink much — in fact, `helmd-blood` temporarily adds `+5.5 MiB` on disk and `+11.6 MiB` `phys_footprint` (`17.6 MiB` RSS) alongside Bun**. The large win lands in **Step 6**, when the Bun runtime (`67 MiB` binary, `~63–129 MiB` `phys_footprint`) is removed completely.

Every figure below is explicitly marked **[measured]** (from macOS `darwin/arm64` runs on this codebase) or **[estimated]**.

| Order | Step / Piece Moving to Blood | What Shrinks When This Step Lands | Memory (`phys_footprint` / RSS) | Shipped Binary Size |
| --- | --- | --- | --- | --- |
| **Done (Waves 0–1 + R3)** | Pure-Blood front door + `WsMux` + auth + 7 HTTP media/health reads + 17 read RPCs + standalone `helmd_oplog` library | Moves read workload off Bun's JSC heap (idle TS child drops from **97–129 MiB** loaded to **~63 MiB** idle **[measured]**). Blood itself is **11.6 MiB footprint / 17.6 MiB RSS** **[measured]**. | Blood: **11.6 / 17.6 MiB** **[measured]**; TS child: **63 / 94 MiB** **[measured]**; Total tree: **74.6 / 111.3 MiB** vs standalone TS **97–129 / 168–185 MiB** **[measured]** | `helmd-blood`: **5.5 MiB** **[measured]** (+ `helmd-oplog-driver`: **1.7 MiB** test-only); Bun runtime still shipped: **67 MiB** **[measured]** |
| **Step 1 (Next — Wave 2)** | **One-Piece Writer Cutover** ([`WRITER_PLAN.md`](./WRITER_PLAN.md)): wire `helmd_oplog` + migrations + `message_search_fts` + `/ws` EventHub/`sinceSeq` + all CRUD write RPCs + media writes + pairing into `--writer`; flip TS to client-only over loopback | TS drops its SQLite RW handle, page cache, `OpLogEngine`, and `EventHub` replay ring; Blood absorbs all core DB + `/ws` traffic directly. | Blood: **~16–22 MiB** **[estimated]**; TS child drops by **~10–15 MiB** to **~50 MiB** **[estimated]**; Total: **~66–72 MiB** **[estimated]** | `helmd-blood`: **~6.5 MiB** **[estimated]**; Bun still shipped (**67 MiB**) |
| **Step 2 (Wave 3a)** | **Hub sync client, mesh peer loop, `Desk` continuity & trigger scheduler** | Removes continuous background polling/JSON churn from Bun's GC heap; all multi-pod sync and cron scheduling become native Blood. | Blood: **~20–26 MiB** **[estimated]**; TS child drops to **~45 MiB** idle **[estimated]** | `helmd-blood`: **~7.5 MiB** **[estimated]**; Bun still shipped (**67 MiB**) |
| **Step 3 (Wave 3b)** | **Agent runtime (`AgentRuntime`) + harness runners (`codex`, `claude`, ACP, direct TLS LLM streaming) + secrets** | Eliminates the heaviest live workload from TypeScript (streaming tool-call transcripts, subprocess pipe buffers, SSE parsers). | Blood: **~24–35 MiB** active **[estimated]**; TS child only needed for connectors/updater/scripts (**~35–40 MiB** **[estimated]**) | `helmd-blood`: **~9 MiB** **[estimated]**; Bun still shipped (**67 MiB**) |
| **Step 4 (Wave 4)** | **Wasm script runtime for Blood-authored automations & app scripts** (host-only `ctx` imports, strict fuel/memory caps) | Replaces `automations/runner.ts` + JS script execution with isolated Wasm instances (0 JS engine). | Blood: **+2–6 MiB** while a Wasm script runs, **0 MiB** idle **[estimated]** | `helmd-blood`: **~10–12 MiB** (incl. Wasmtime/WAMR C shim) **[estimated]**; Bun still shipped (**67 MiB**) |
| **Step 5 (Wave 5)** | **Remaining tail: Slack/GitHub connectors, Ardia/CDP browser bridge, dictation, GitHub release updater, OAuth/MCP/Antigravity proxies** | Brings TS route/RPC count to **0 / 39** and **0 / 214**. | Blood: **~25–35 MiB** total **[estimated]**; TS child ready for removal | `helmd-blood`: **~12–14 MiB** **[estimated]** |
| **Step 6 (Final Cutover)** | **Delete Bun / TypeScript `helmd` child process from the bundle** | **The main payoff:** removes the entire Bun/JavaScriptCore runtime and bundled TS daemon from both RAM and disk. | **Total `helmd` RAM drops from 97–129 MiB `phys_footprint` (168–185 MiB RSS) [measured] to ~20–35 MiB `phys_footprint` (~30–45 MiB RSS) [estimated] (~4–5x reduction)** | **Shipped `helmd` binary drops from ~67+ MiB (Bun runtime [measured] + JS bundle) to ~12–14 MiB single native binary [estimated] (~5x smaller)** |

---

## Architecture Notes

- **Supervisor trap surface:** Zero SQLite, zero business logic, and zero user scripts run in the supervisor. A Blood runtime trap (`bounds_check`, integer overflow, OOM abort) inside `pkg/http`, `supervisor.blood`, or `ws_mux.blood` would still exit the supervisor (`101`), so the supervisor stays minimal (sockets, routing table, child supervision, and 1-hop `Fs.read_exact_at` of worker-validated media plans).
- **Benchmarks & verification scripts:**
  - Latency, parity & memory history: [`BENCHMARKS.md`](./BENCHMARKS.md)
  - Wire contract suite: `tests/wire-contract/` (`g1_health_auth.test.ts`, `g2_core_crud_ws.test.ts`, `g3_media_updates_repl.test.ts`)
  - Adversarial front-door hardening: `tests/wire-contract/frontdoor-hardening.test.ts`
  - Realistic-scale parity & latency benchmark: `tests/wire-contract/wave1-scale-bench.ts`
  - IANA DST / presentation-budget / rotation / `SIGKILL` watchdog verification: `tests/wire-contract/r3_part1_verify.ts`
  - Standalone op-log engine differential proof: `tests/wire-contract/oplog-engine-diff.ts`
