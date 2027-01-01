# @helm/daemon — `helm` / `helmd`

One Bun process per pod (and the unified `helm` CLI). It serves the canonical "UI = Agent" API on top of the embedded `@helm/core`: RPC, a live event stream, an MCP server, the Android companion, Helm's plugin in Ardia, schedules and events, the agent runtime, the pod mesh, and the standalone `helm hub` CLI.

```sh
bun run --filter @helm/daemon dev      # or: bun packages/daemon/src/cli.ts d
helm d --print-token                    # owner and Ardia plugin tokens (alias: helmd --print-token)
helm hub status                         # standalone Helm Hub CLI (no daemon required)
helm join <helm-pair:...|url>           # pair using a one-time pairing code
helm update [--check]                   # self-update helm / helmd from GitHub Releases
```

> `helmd` remains a 100% backward-compatible alias (invoking the compiled binary as `helmd` starts the daemon directly, while invoking it as `helm` exposes `helm d`, `helm hub`, `helm join`, and `helm update`).

## Listening: loopback + Tailscale, no flags

Plain `helm d` (or `helmd`) listens on `127.0.0.1:4242`, and, when Tailscale is up, also on this machine's Tailscale IPv4 (`100.64.0.0/10`) on the same port:

```
helmd 0.1.3 listening on http://127.0.0.1:4242 and http://100.75.158.99:4242 (tailnet)
```

- Other pods, your phone, and browsers on your other computers reach the pod with no `HELM_HOST`, and its pairing codes advertise `http://<tailscale-ip>:4242` (`mesh.ticket.create` reports `reachable: true`).
- It never binds LAN or public interfaces, so port 4242 stays closed on coffee-shop Wi-Fi. Requests over the tailnet always need the owner token. Tokenless access is only for loopback.
- The Tailscale address comes from the network interfaces (`tailscale0` on Linux, `utun*` on macOS, `Tailscale` on Windows), falling back to `tailscale ip -4`. Without Tailscale, helmd serves `127.0.0.1` only. If the Tailscale address can't be bound, helmd logs a warning and keeps serving loopback.
- `HELM_TAILSCALE=0` turns this off. Setting `HELM_HOST` (or `--host`) binds exactly that one address instead: `127.0.0.1` for loopback-only, `0.0.0.0` for every interface (pair with `HELM_ADVERTISE_URL` if peers need a specific URL).

## ACP-first quickstart (no API keys)

Helm drives local coding agents over the [Agent Client Protocol](https://agentclientprotocol.com): they bring their own login (subscription or CLI auth), Helm brings the task graph, memory and tools. Agents run their tool calls without asking for approval. Install any harness, then point a role at it:

| Harness | Preset | Launches |
|---|---|---|
| OpenCode | `opencode` | `opencode acp` |
| Claude Code | `claude-acp` | the installed `claude` CLI, else `claude-agent-acp`, or `npx -y @zed-industries/claude-agent-acp` |
| Codex | `codex-acp` | the installed `codex` CLI, else `codex-acp`, or `npx -y @zed-industries/codex-acp` |
| Gemini CLI | `gemini-acp` | `gemini --acp` |
| Antigravity | `antigravity-acp` | `agy acp` |
| anything else | `custom` | your `acpCommand` + `acpArgs` |

```jsonc
// agents.upsert → role.modelConfig
{ "provider": "acp", "model": "default", "acpPreset": "opencode", "acpCwd": "/path/to/repo" }
{ "provider": "acp", "model": "default", "acpCommand": "/opt/bin/my-agent", "acpArgs": ["--stdio"] }
```

`acp.discover` (and **Settings → Harnesses & Runs** in Helm) lists what is installed on the pod, what can run through `npx`, and versions. In the **Set up Helm** dialog, *ACP (Local Agent Harness)* is the default provider and needs no credential. Direct API providers (`anthropic`, `openai`, `gemini`, `openrouter`, `openai-compatible`) keep working side by side.

How an ACP run works (`src/acp`):

- One agent process per launch config (`Bun.spawn`, NDJSON JSON-RPC 2.0 on stdio, zero dependencies), `initialize` with protocol version 1, and one ACP session per Helm thread. Follow-up turns in a thread reuse the live session and send only new messages; archiving the thread, editing the role, or 15 idle minutes drops it. Forks start a fresh session.
- `session/new` attaches Helm's own `/mcp` (`type: "http"` with `Authorization: Bearer <owner token>`, `X-Helm-Thread: <thread>`), so the agent gets every Helm tool, attributed to the current run and requester. Agents without HTTP MCP support get the same server through a stdio bridge (`src/acp/mcp-stdio-proxy.ts`).
- A non-`default` `model` / `effort` is applied with `session/set_config_option` (or `session/set_model`) when the agent advertises it.
- `agent_message_chunk` streams as `message.delta` under the final message id; thoughts, tool calls and plans update the run summary (`run.updated`); tool calls are recorded on the reply; `usage` and `usage_update` costs land on the run.
- Agents run tool calls without asking for approval. If a harness still sends `session/request_permission`, Helm answers `allow_once` (`allow_always` when that is the only allow option) and records the call as `acp.<kind>` (`acp.read`, `acp.edit`, `acp.execute`, …).
- Helm advertises no client `fs` / `terminal` capabilities, so harnesses use their own sandboxed tools; if one calls `fs/*` anyway, Helm serves the request. `HELM_*` tokens are stripped from the agent's environment.
- Cancelling a run sends `session/cancel`, answers any pending permission request with `cancelled`, and kills the agent if it ignores the cancel for 10 s. `helmd` shutdown kills all agent processes.

| Env | Default |
|---|---|
| `HELM_PORT` / `HELM_HOST` | `4242` / `auto`: `127.0.0.1` plus the Tailscale IPv4 when Tailscale is up. Any other value binds only that address. |
| `HELM_DATA_DIR` / `HELM_DB_PATH` | `~/.helm` / `<data>/helm.db` |
| `HELM_TOKEN`, `HELM_CHROME_TOKEN`, `HELM_MESH_TOKEN` | independent tokens (owner, Ardia plugin, mesh) generated and stored in `<data>/credentials.json` (mode 0600). Pods share a mesh token; pairing (below) adopts it live, so you rarely set `HELM_MESH_TOKEN` by hand. |
| `HELM_PEERS`, `HELM_TAILSCALE`, `HELM_ADVERTISE_URL`, `HELM_POD_NAME` | no explicit peers. `HELM_TAILSCALE=1` listens and advertises on the Tailscale address, and discovery considers peers tagged `tag:helm` when the CLI exists. |
| `HELM_ALLOW_LOOPBACK_NOAUTH`, `HELM_ALLOWED_ORIGINS` | tokenless access from local Host and Origin is enabled. Additional browser origins require an owner token. |
| `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` (Socket Mode), `HELM_SLACK_OWNER_ID` | Slack off |
| `HELM_GITHUB_REVIEWER_LOGIN` | Optional reviewer GitHub login for automated PR review checks. GitHub webhooks arrive through Helm Hub. |
| `HELM_PUBLIC_BROWSER_URL`, `HELM_PUBLIC_BROWSER_TOKEN` | no Blood Browser: public pages open in Chromium. The CDP address (`ws://…`) of one and the token it wants; both or neither. |
| `HELM_PLAYWRIGHT`, `HELM_PLAYWRIGHT_IDLE_MS` | helmd's own Chromium is on and stays open once used. `0` turns it off; a time closes it after that long without use. |
| `HELM_WEB_DIR` | no pages. The Helm app sets it to the folder with Helm's built interface, which helmd serves at `/app/`. |
| `HELM_MODEL_PRICING` | JSON overrides for the USD/MTok table |

What Helm remembered before Matters (facts, memory blocks, episodes) stays in `helm.db`, but nothing shows it any more. At each start, and after a sync from an older Helm, `helmd` copies facts and blocks it does not have yet into Matters and episodes into `<data>/old-memory-episodes.md` (mode 0600). Of the blocks named `guide:<name>`, the best one for each name is a skill. Each fact, and each text of a block, becomes one Matter of its own, written once: what you edit or archive there stays so, and several facts about one thing are several small Matters. A fact that ends later, on another computer, stays as it was copied. A computer that still runs an older Helm, or whose Matters from then were not synced yet, can have a Matter of the same fact, which then shows twice. When a sync stops in the middle of one copied Matter, that Matter has only its title and first line until the rest arrives; the whole text stays in the old rows. A copy that fails shows on the Memory page and in `system.diagnostics`.

ACP roles need no model credentials. For direct API roles, model credentials are never stored in the replicated data. Each role's `modelConfig.apiKeyEnvOrRef` points at `env:VAR` or at `secret:name`. Named secrets live in `<data>/secrets.json` (mode 0600) and are set through the `secrets.set` RPC.

## Endpoints

| Route | Auth | Contract |
|---|---|---|
| `GET /health`, `GET /api/health` | public subset; full details with owner auth | pod, version, uptime, active runs and other work, browser, peers |
| `POST /api/rpc` | owner | `RpcRequest` → `RpcResponse` for all protocol `RpcMethods`, plus the daemon methods below. Large lists and pages are gzipped for callers on other machines that accept it (`src/util/rpc-gzip.ts`). |
| `GET /app/` | none; the page signs in like any other client | Helm's interface, when `HELM_WEB_DIR` is set |
| `GET /ws/events` (Helm's pages and the Ardia plugin), `GET /ws` (phone) | owner (loopback, bearer header, or `?token=`) | `HelmServerFrame` hello, then `subscribe {topics, sinceSeq}` with replay; `rpc` frames; heartbeat every 25 s |
| `POST/GET/DELETE /mcp` | owner; optional `X-Helm-Thread` acts as Helm in that thread (attributed to the thread's run) | MCP Streamable HTTP (JSON responses), `helm_*` tools |
| `POST /api/events/android` | bearer + `X-Helm-Scope: owner` | `AndroidControlEvent`. `Idempotency-Key` dedupes. Returns 202 when new, 200 for a duplicate, 409 for an unknown command result. |
| `GET /api/events/android/commands` | bearer + `X-Helm-Scope: owner` | one `AndroidCommand`, or 204 when none is queued |
| `GET/POST /api/mesh/ops`, `POST /api/mesh/heartbeat`, `POST /api/mesh/browser/action` | mesh token + HMAC-signed bodies | op-log pull and push, pod registry, browser failover |
| `WS /ws/chrome-ext` | token from `browser.pairing` in `hello` | Helm's plugin in Ardia (`ArdiaMessage`), see [agents-bridge.md](../../docs/ardia/agents-bridge.md) |
| `WS /ws/desktop`, `POST /api/desktop/call` | see [app-link.md](../../docs/ardia/app-link.md) | the link between Helm's pages and the Helm app |

Daemon RPC methods:

- ACP: `acp.discover`
- Triggers (`src/triggers`): `triggers.list`, `triggers.save`, `triggers.delete`, `triggers.runNow`
- Agents and tools: `run.dispatch`, `runs.get`, `tools.list`, `tools.call`
- Browser: `browser.status`, `browser.tabs.list`, `browser.stop_all`, `browser.pairing`
- MCP and CLIs: `mcp.servers.list`, `mcp.servers.register`, `mcp.servers.remove`, `cli.list`, `cli.register`, `cli.run`
- Mesh: `mesh.status`, `mesh.sync`, `mesh.ticket.create`, `mesh.ticket.status`, `mesh.ticket.cancel`, `mesh.devices.list`, `mesh.devices.remove`, `mesh.add_peer`, `mesh.remove_peer`
- Secrets: `secrets.set`, `secrets.list`

## Architecture

- **Schedules and events** (`src/triggers`, `src/events`). One synced list (`triggers.*`) covers repeating schedules, one-time reminders, and event triggers, driven by a single clock (`TriggerClock`). Incoming events from Slack Socket Mode, Android, Hub-polled webhooks (`GET /api/events/poll` → `POST /api/events/done`), and Helm's own lifecycle (`helm.*`) go through `TriggerEvents` (`offer` / `tell`) with deterministic `startOnce` keys, chain guards (`startedByHelm`), and a 6/hour rate cap per trigger for self-caused events. Direct `/api/webhooks/*` routes, the event inbox, and routing rules are gone; automations are tools the agent runs inside a turn rather than self-triggering.
- **Agent runtime** (`src/agents`). Each run loads the role's instructions, the summaries of recent memories (Matters), and the thread history. Agents use the same tool surface that `/mcp` exposes. Tool calls run without asking for approval: the agent checks in with the owner in chat when its instructions or the owner's habits call for it. Token use and cost are recorded on every turn. Side chats of ephemeral agents archive themselves and post their result to the task. Agent-to-agent chains stop after 6 hops; a T3 Code result, a schedule or another event starts the count again.
- **LLM router** (`src/llm`) uses native `fetch` and streaming for every provider:
  - Anthropic Messages: adaptive thinking, `output_config.effort`, prompt caching on the system prompt and tools, eager tool-input streaming, thinking-block replay, and `fallbacks: "default"` on the first-party API for models that support it
  - OpenAI Responses: reasoning effort and encrypted reasoning replay
  - Gemini `streamGenerateContent`
  - Chat Completions, for OpenRouter and any OpenAI-compatible `baseUrl`

  It also includes a `MockLlmProvider` for tests.
- **Mesh** (`src/mesh`). In standalone mode a pod needs nothing else. In mesh mode, pods heartbeat each other and pull and push HLC op-logs. There is no anchor lease: single-computer background duties (Slack Socket Mode, GitHub polling, Hub event polling) run on the online pod with the lowest id (`desk.leads()`).
  - **Pairing, live (one-time tickets).** `mesh.ticket.create({ kind })` creates a one-time pairing code (`helm-pair:<base64url({url, ticket, podName})>`) and phone QR link (`helm://pair?code=...`) valid for 10 minutes and usable once (never carrying a long-lived token). The joining phone or computer exchanges the ticket at `POST /api/pair/exchange` for its own revocable device token (phones never receive the mesh token; computers exchange the one-time ticket for mesh access over the live exchange). `mesh.add_peer({ pairCode })` on another computer exchanges the ticket, adopts the mesh token, heartbeats, and syncs both ways immediately; on any failure the token and peer list roll back. Closing the dialog cancels the ticket (`mesh.ticket.cancel`), wrong guesses are rate-limited and slowed down, and paired devices can be revoked anytime (`mesh.devices.remove`). In Helm: Settings → Computers → Add a computer / Add phone. CLI: `helm join <helm-pair:...|url> [--token T]` (alias: `helmd join ...`; uses the running local daemon, else exchanges the ticket and writes the files below for the next start).
  - **Persistence.** Added and heartbeat-learned peers live in `<data>/mesh-peers.json` (0600) and merge with `HELM_PEERS` at startup; an adopted mesh token is written to `<data>/credentials.json` (0600). `mesh.remove_peer` forgets a peer, and heartbeats from it do not re-add it until you add it again.
  - **Advertised URL.** Without `HELM_ADVERTISE_URL`, a pod advertises `http://<tailscale-ip>:<port>` whenever it listens there: by default when Tailscale is up, or with `HELM_HOST=0.0.0.0`. A loopback-only pod (no Tailscale, or `HELM_HOST=127.0.0.1`) still pairs outward, but its pairing code is flagged unreachable with a hint.
- **Browser** (`src/browser`) has these modes: `user-chrome` uses the person's own browser (Ardia, through Helm's plugin), `managed-pod` an installed Chrome or Chromium that helmd starts, `public` Blood Browser for signed-out public pages, and `auto` picks. A page Blood Browser can't show opens in Chromium, by the rule in `public-page.ts`, and the agent is told; a tab that is open never changes browsers. When neither is available locally, the request fails over to a peer advertising the needed capability. During a human takeover the router returns `humanTakeover: true` and does not fail over. A step that somebody stopped does not fail over either, also when it ran on a peer. Agents can ask for one only in Ardia. `browser.stop_all` ends running steps, takes back every shared tab and closes the managed browser's tabs.

## Client contract notes

- A Helm page opened from another computer asks for the owner token and uses it for RPC and `/ws/events`. Local Host and Origin can use tokenless loopback access when enabled.
- Mobile web cannot send headers on a WebSocket, so `/ws` also accepts `?token=`.
- `message.delta.messageId` matches the `id` of the final `message.created`, which is what the pages' store needs to close the streaming bubble.
- Agent CLI subprocesses inherit the daemon user's file and credential access.
