# @helm/daemon — `helmd`

One Bun process per pod. It serves the canonical "UI = Agent" API on top of the embedded `@helm/core`: RPC, a live event stream, an MCP server, the Android and Chrome companions, webhooks, the agent runtime, and the pod mesh.

```sh
bun run --filter @helm/daemon dev      # or: bun packages/daemon/src/cli.ts
helmd --print-token                     # owner + Chrome pairing tokens
```

## Listening: loopback + Tailscale, no flags

Plain `helmd` listens on `127.0.0.1:4242`, and, when Tailscale is up, also on this machine's Tailscale IPv4 (`100.64.0.0/10`) on the same port:

```
helmd 0.1.3 listening on http://127.0.0.1:4242 and http://100.75.158.99:4242 (tailnet)
```

- Other pods, your phone, and remote desktops on your tailnet reach the pod with no `HELM_HOST`, and its join code advertises `http://<tailscale-ip>:4242` (`mesh.join_info` reports `reachable: true`).
- It never binds LAN or public interfaces, so port 4242 stays closed on coffee-shop Wi-Fi. Requests over the tailnet always need the owner token. Tokenless access is only for loopback.
- The Tailscale address comes from the network interfaces (`tailscale0` on Linux, `utun*` on macOS, `Tailscale` on Windows), falling back to `tailscale ip -4`. Without Tailscale, helmd serves `127.0.0.1` only. If the Tailscale address can't be bound, helmd logs a warning and keeps serving loopback.
- `HELM_TAILSCALE=0` turns this off. Setting `HELM_HOST` (or `--host`) binds exactly that one address instead: `127.0.0.1` for loopback-only, `0.0.0.0` for every interface (pair with `HELM_ADVERTISE_URL` if peers need a specific URL).

## ACP-first quickstart (no API keys)

Helm drives local coding agents over the [Agent Client Protocol](https://agentclientprotocol.com): they bring their own login (subscription or CLI auth), Helm brings the task graph, memory, policy engine and Decision Inbox. Install any harness, then point a role at it:

| Harness | Preset | Launches |
|---|---|---|
| OpenCode | `opencode` | `opencode acp` |
| Claude Code | `claude-acp` | `claude-agent-acp`, or `npx -y @zed-industries/claude-agent-acp` |
| Codex | `codex-acp` | `codex-acp`, or `npx -y @zed-industries/codex-acp` |
| Gemini CLI | `gemini-acp` | `gemini --acp` |
| Antigravity | `antigravity-acp` | `agy acp` |
| anything else | `custom` | your `acpCommand` + `acpArgs` |

```jsonc
// agents.upsert → role.modelConfig
{ "provider": "acp", "model": "default", "acpPreset": "opencode", "acpCwd": "/path/to/repo" }
{ "provider": "acp", "model": "default", "acpCommand": "/opt/bin/my-agent", "acpArgs": ["--stdio"] }
```

`acp.discover` (and **Settings → Harnesses & Runs** in the desktop app) lists what is installed on the pod, what can run through `npx`, and versions. In the desktop **New agent** dialog, *ACP (Local Agent Harness)* is the default provider and needs no credential. Direct API providers (`anthropic`, `openai`, `gemini`, `openrouter`, `openai-compatible`) keep working side by side.

How an ACP run works (`src/acp`):

- One agent process per launch config (`Bun.spawn`, NDJSON JSON-RPC 2.0 on stdio, zero dependencies), `initialize` with protocol version 1, and one ACP session per Helm thread. Follow-up turns in a thread reuse the live session and send only new messages; archiving the thread, editing the role, or 15 idle minutes drops it. Forks start a fresh session.
- `session/new` attaches Helm's own `/mcp` (`type: "http"` with `Authorization: Bearer <owner token>`, `X-Helm-Thread: <thread>`), so the agent gets every Helm tool under Helm's policy, attributed to the current run and requester. Agents without HTTP MCP support get the same server through a stdio bridge (`src/acp/mcp-stdio-proxy.ts`).
- A non-`default` `model` / `effort` is applied with `session/set_config_option` (or `session/set_model`) when the agent advertises it.
- `agent_message_chunk` streams as `message.delta` under the final message id; thoughts, tool calls and plans update the run summary (`run.updated`); tool calls are recorded on the reply; `usage` and `usage_update` costs land on the run.
- Every `session/request_permission` is evaluated as `acp.<kind>` (`acp.read`, `acp.edit`, `acp.execute`, `acp.delete`, `acp.fetch`, …) against the target (path, command or URL) by `core.evaluateToolCall`. `allow` → `allow_once`, `deny` → `reject_once`, `needs_approval` → a Decision Inbox entry with the run in `waiting_decision`; approve once → `allow_once`, approve with allowance → `allow_always` (and the allowance auto-approves the next match), deny → `reject_once`. Credential-looking targets (`.env`, `~/.ssh`, `~/.aws`, …) are classed `payments_auth_secrets` and denied by default. New ACP roles from the desktop start with `helm.*`, `memory.*`, `acp.*` and ask before `acp.execute` / `acp.delete`.
- Helm advertises no client `fs` / `terminal` capabilities, so harnesses use their own sandboxed tools; if one calls `fs/*` anyway, it is gated as `acp.fs.read` / `acp.fs.write`. `HELM_*` tokens are stripped from the agent's environment.
- Cancelling a run sends `session/cancel`, answers any pending permission request with `cancelled`, and kills the agent if it ignores the cancel for 10 s. `helmd` shutdown kills all agent processes.

| Env | Default |
|---|---|
| `HELM_PORT` / `HELM_HOST` | `4242` / `auto`: `127.0.0.1` plus the Tailscale IPv4 when Tailscale is up. Any other value binds only that address. |
| `HELM_DATA_DIR` / `HELM_DB_PATH` | `~/.helm` / `<data>/helm.db` |
| `HELM_TOKEN`, `HELM_CHROME_TOKEN`, `HELM_MESH_TOKEN` | independent tokens generated and stored in `<data>/credentials.json` (mode 0600). Pods share a mesh token; pairing (below) adopts it live, so you rarely set `HELM_MESH_TOKEN` by hand. |
| `HELM_PEERS`, `HELM_TAILSCALE`, `HELM_ADVERTISE_URL`, `HELM_POD_NAME` | no explicit peers. `HELM_TAILSCALE=1` listens and advertises on the Tailscale address, and discovery considers peers tagged `tag:helm` when the CLI exists. |
| `HELM_ALLOW_LOOPBACK_NOAUTH`, `HELM_ALLOWED_ORIGINS` | tokenless access from local Host and Origin is enabled. Additional browser origins require an owner token. |
| `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` (Socket Mode), `HELM_SLACK_OWNER_ID` | Slack off |
| `GITHUB_WEBHOOK_SECRET`, `HELM_GITHUB_REVIEWER_LOGIN` | GitHub off. Set the reviewer's GitHub login to let its authenticated comments update the automated review gate. |
| `HELM_MODEL_PRICING` | JSON overrides for the USD/MTok table |

ACP roles need no model credentials. For direct API roles, model credentials are never stored in the replicated data. Each role's `modelConfig.apiKeyEnvOrRef` points at `env:VAR` or at `secret:name`. Named secrets live in `<data>/secrets.json` (mode 0600) and are set through the `secrets.set` RPC.

## Endpoints

| Route | Auth | Contract |
|---|---|---|
| `GET /health`, `GET /api/health` | public subset; full details with owner auth | pod, version, uptime, active runs, browser, peers, anchor |
| `POST /api/rpc` | owner | `RpcRequest` → `RpcResponse` for all protocol `RpcMethods`, plus the daemon methods below. Large lists and pages are gzipped for callers on other machines that accept it (`src/util/rpc-gzip.ts`). |
| `GET /ws/events` (desktop), `GET /ws` (mobile) | owner (loopback, bearer header, or `?token=`) | `HelmServerFrame` hello, then `subscribe {topics, sinceSeq}` with replay; `rpc` frames; heartbeat every 25 s |
| `GET /api/events/stream` | owner | SSE. `data:` is the `HelmServerFrame` event frame, `id:` is its seq. Takes `Last-Event-ID` or `?sinceSeq=`, and `?topics=a,b`. |
| `POST/GET/DELETE /mcp` | owner; optional `X-Helm-Thread` acts as Helm in that thread (policy gating, attributed to the thread's run) | MCP Streamable HTTP (JSON responses), `helm_*` tools |
| `POST /api/events/android` | bearer + `X-Helm-Scope: owner` | `AndroidControlEvent`. `Idempotency-Key` dedupes. Returns 202 when new, 200 for a duplicate, 409 for an unknown command result. |
| `GET /api/events/android/commands` | bearer + `X-Helm-Scope: owner` | one `AndroidCommand`, or 204 when none is queued |
| `POST/GET /api/android/commands`, `GET /api/events/android/commands/:id` | owner | enqueue a command, list commands, get one command's status |
| `POST /api/import/helm-v1` | owner | JSON `{path}`, `{data}` or a raw export, or raw SQLite bytes |
| `POST /api/webhooks/slack` | `X-Slack-Signature` v0 | Events API, `url_verification`, self-bot suppression |
| `POST /api/webhooks/github` | `X-Hub-Signature-256` | `X-GitHub-Delivery` dedupe; updates PR, CI and Codex review state on linked tasks |
| `POST /api/webhooks/:connectorId` | per-connector HMAC (`X-Helm-Signature: sha256=`) or bearer | requires `Idempotency-Key` |
| `GET/POST /api/mesh/ops`, `POST /api/mesh/heartbeat`, `POST /api/mesh/browser/action` | mesh token + HMAC-signed bodies | op-log pull and push, pod registry, browser failover |
| `WS /ws/chrome-ext` | pairing token in `hello` | the Chrome companion relay protocol (`ChromeExtMessage`) |

Daemon RPC methods:

- ACP: `acp.discover`
- Agents and tools: `run.dispatch`, `runs.get`, `runs.stats`, `decisions.next`, `tasks.move`, `tools.list`, `tools.call`
- Browser: `browser.status`, `browser.tabs`, `browser.action`, `browser.takeover`, `browser.revoke`, `browser.stop_all`, `browser.pairing`
- MCP and CLIs: `mcp.servers.list`, `mcp.servers.register`, `mcp.servers.remove`, `mcp.tools.list`, `mcp.tools.call`, `cli.list`, `cli.register`, `cli.run`
- Import and learning: `importer.helm_v1`, `learner.run`
- Android: `android.commands.enqueue`, `android.commands.list`
- Mesh: `mesh.status`, `mesh.sync`, `mesh.join_info`, `mesh.add_peer`, `mesh.remove_peer` (`mesh.peers.add` kept for older clients)
- Cron: `cron.jobs.list`, `cron.jobs.upsert`, `cron.jobs.remove`, `cron.tick`
- Secrets: `secrets.set`, `secrets.list`

## Architecture

- **Event bus** (`src/events`). Every connector normalizes its input into `core.ingestEvent`, which dedupes events and routes them with deterministic rules. No model call happens unless a rule asks for one: `wake_role` starts a run, `create_task` files a task, and anything else stays in the inbox. The Cron connector fires only on the mesh anchor, with one lease per tick.
- **Agent runtime** (`src/agents`). Each run loads the role's instructions, its working memory (global, role and task blocks), and the thread history. Agents use the same tool surface that `/mcp` exposes. The runtime calls `core.evaluateToolCall` before every tool call. A `needs_approval` result opens a decision and parks the run in `waiting_decision`. Once the owner resolves the decision, the run resumes at the same tool call. A denial goes back to the model as a tool error. Token use and cost are recorded on every turn. Side chats of ephemeral agents archive themselves and post their result to the task. Agent-to-agent chains stop after 6 hops. The boundary learner only writes proposals; it never applies them, and each proposal lists the IDs of the messages that led to it.
- **LLM router** (`src/llm`) uses native `fetch` and streaming for every provider:
  - Anthropic Messages: adaptive thinking, `output_config.effort`, prompt caching on the system prompt and tools, eager tool-input streaming, thinking-block replay, and `fallbacks: "default"` on the first-party API for models that support it
  - OpenAI Responses: reasoning effort and encrypted reasoning replay
  - Gemini `streamGenerateContent`
  - Chat Completions, for OpenRouter and any OpenAI-compatible `baseUrl`

  It also includes a `MockLlmProvider` for tests.
- **Mesh** (`src/mesh`). In standalone mode a pod needs nothing else. In mesh mode, pods heartbeat each other, pull and push HLC op-logs, and elect the lowest online pod id as anchor. That pod holds a fenced lease, and when it goes offline the next pod takes over.
  - **Pairing, live.** `mesh.join_info` returns a one-line join code (`helm-mesh:<base64url({url, meshToken, podName})>`). `mesh.add_peer({ joinCode })` (or `{ url, meshToken }`) on another pod adopts that mesh token, heartbeats, and syncs both ways immediately; on any failure the token and peer list roll back. The pod being joined learns the joiner from its signed heartbeat, so one add links both pods. Desktop: Settings → Pods & Mesh → Copy join code / Add pod. CLI: `helmd join <helm-mesh:...|url> [--token T]` (uses the running local helmd, else writes the files below for the next start).
  - **Persistence.** Added and heartbeat-learned peers live in `<data>/mesh-peers.json` (0600) and merge with `HELM_PEERS` at startup; an adopted mesh token is written to `<data>/credentials.json` (0600). `mesh.remove_peer` forgets a peer, and heartbeats from it do not re-add it until you add it again.
  - **Advertised URL.** Without `HELM_ADVERTISE_URL`, a pod advertises `http://<tailscale-ip>:<port>` whenever it listens there: by default when Tailscale is up, or with `HELM_HOST=0.0.0.0`. A loopback-only pod (no Tailscale, or `HELM_HOST=127.0.0.1`) still pairs outward, but its join code is flagged unreachable with a hint.
- **Browser** (`src/browser`) supports three modes: `user-chrome` uses the extension hub, `managed-pod` uses Playwright (only when it is installed), and `auto` tries both. When neither is available locally, the request fails over to a peer advertising the needed capability. During a human takeover the router returns `humanTakeover: true` and does not fail over.

## Client contract notes

- Desktop accepts an owner token in the Pod connection dialog and uses it for RPC and `/ws/events`. Local Host and Origin can use tokenless loopback access when enabled.
- Mobile web cannot send headers on a WebSocket, so `/ws` also accepts `?token=`.
- `message.delta.messageId` matches the `id` of the final `message.created`, which is what the desktop store needs to close the streaming bubble.
- Daily allowance budgets are spent on the pod that issued the allowance. Agent CLI subprocesses use the `payments_auth_secrets` policy because they inherit the daemon user's access.
