# Extending `helmd-blood --alone` in Parallel (3 Helpers, Zero Conflicts)

Three helpers build out `packages/helmd-blood/daemon/` concurrently. All extension points are wired in [`daemon/alone_registry.blood`](./daemon/alone_registry.blood) and [`daemon/alone_ws.blood`](./daemon/alone_ws.blood) with **one registration line per area**.

## File Ownership (Do Not Edit Each Other's Area Files)

| Helper | Owned Entry Stub (already registered!) | Owned Private Sibling Files | Scope |
| --- | --- | --- | --- |
| **Helper 1** (`xd/helmd-blood`) | `daemon/area_continuity.blood` | `continuity_*.blood`, `secrets_*.blood`, `hub_loop_*.blood`, `desktop_*.blood`, `updates_*.blood` | Background Hub sync, RO handles, thin supervisor, `SecretStore`, Continuity (`Desk`/handover/checkpoints/beats/triggers clock), remaining settings/mesh/updates/desktop/android/`/app` |
| **Helper 2** (Agents) | `daemon/area_agents.blood` | `agents_*.blood`, `mcp_*.blood`, `browser_*.blood`, `connectors_*.blood`, `dictation_*.blood` | `AgentRuntime`, harnesses (`codex`/`claude`/ACP/LLM), `RunExecutor` hooks, MCP, CLI, Browser, Slack/GitHub, Dictation audio, Debug |
| **Helper 3** (Scripts / Wasm) | `daemon/area_scripts.blood` | `scripts_*.blood`, `wasm_*.blood`, `apps_*.blood` | Wasm automations & company apps (`automations.*`, `apps.*`, `company.*`) |

Because `alone_registry.blood` already calls `area_continuity_*`, `area_agents_*`, and `area_scripts_*`, **no helper needs to edit `alone.blood` or `alone_registry.blood` at all** unless adding an entirely new area (which is a single line in `alone_dispatch_registered_rpc` / `alone_dispatch_registered_http`).

## 1. Handling RPCs & HTTP Routes

Each `area_<name>.blood` implements two dispatch functions:
- `area_<name>_rpc(mut st: AloneState, ctx: AloneRpcCtx, ws_hub: view AloneWsHub) -> AloneRpcDispatch`
  - Auth, caller scope (`alone_rpc_scope`), and envelope/params-object validation have **already** run before your function is called.
  - Return `AloneRpcDispatch.Reply { status: 200u16, body: helmd_protocol.rpc_ok_raw(ctx.id, ...), event: .Some(AloneEvent { topic, event_type, event_json }) }` (or `.None`), or `AloneRpcDispatch.Unhandled` to fall through.
- `area_<name>_http(mut st: AloneState, ctx: AloneHttpCtx, req: http.Request, ws_hub: view AloneWsHub) -> AloneHttpDispatch`
  - Authenticate with `authenticate(...)` / `authenticate_with_device(...)` / `authenticate_allow_query_with_device(...)` as required by `tests/wire-contract/access-matrix.ts`.
  - Return `AloneHttpDispatch.Reply(resp)` or `AloneHttpDispatch.Unhandled`.

## 2. Background Threads: `AloneWriter` & `AloneEventPublisher`

In `area_<name>_start(writer: view AloneWriter, ws_hub: view AloneWsHub)`:
- Clone the sole SQLite writer handle for any background thread:
  - `let w = writer.share()` (must be released with `AloneWriter.release(move w)` when the thread exits).
  - Commit synced ops: `w.commit(table, entity_id, kind, fields_json, false, .None, .None)` (automatically fires `alone_notify_op_committed`).
  - Apply remote ops: `w.apply_remote_ops(ops_json)`.
  - Write pod-local tables: `w.exec_local_sql(sql, params_json)`.
  - Open a concurrent read-only SQLite handle (zero writer contention): `w.open_readonly_db()`.
- Clone a thread-movable `/ws` event publisher for any background thread:
  - `let events = ws_hub.publisher()` (must be released with `AloneEventPublisher.release(move events)` on thread exit).
  - Broadcast events: `events.publish("threads", "message.delta", json)` (assigns monotonic `seq`; durable events are buffered in the 5,000-frame `sinceSeq` replay ring; ephemeral `message.delta`, `message.tool_call`, `heartbeat` bypass the ring).
  - Revoke live WS connections: `events.disconnect_device(id, 4001u16, "...")` or `events.disconnect_token(tok, 4001u16, "...")`.

## 3. Shared `RunExecutor` Interface (Continuity <-> Agents)

Defined in `alone_registry.blood` (`RunStartRequest`, `RunStartResult`, `ActiveRunSummary`) and implemented in `area_agents.blood`:
- `run_executor_start(req: RunStartRequest) -> RunStartResult`
- `run_executor_cancel(run_id: str) -> bool`
- `run_executor_active_runs() -> Vec<ActiveRunSummary>`

Continuity (`Desk`, handover, trigger clock) invokes these hooks without depending on harness internals.
