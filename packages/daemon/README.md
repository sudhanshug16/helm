# @helm/daemon — `helmd`

One Bun process per pod. It serves the canonical "UI = Agent" API on top of the embedded `@helm/core`: RPC, a live event stream, an MCP server, the Android and Chrome companions, webhooks, the agent runtime, and the pod mesh.

```sh
bun run --filter @helm/daemon dev      # or: bun packages/daemon/src/cli.ts
helmd --print-token                     # owner + Chrome pairing tokens
```

| Env | Default |
|---|---|
| `HELM_PORT` / `HELM_HOST` | `4242` / `127.0.0.1` |
| `HELM_DATA_DIR` / `HELM_DB_PATH` | `~/.helm` / `<data>/helm.db` |
| `HELM_TOKEN`, `HELM_CHROME_TOKEN`, `HELM_MESH_TOKEN` | independent tokens generated and stored in `<data>/credentials.json` (mode 0600). Set the same `HELM_MESH_TOKEN` on every member of a mesh. |
| `HELM_PEERS`, `HELM_TAILSCALE`, `HELM_ADVERTISE_URL`, `HELM_POD_NAME` | no explicit peers. Tailscale discovery considers peers tagged `tag:helm` when the CLI exists. |
| `HELM_ALLOW_LOOPBACK_NOAUTH`, `HELM_ALLOWED_ORIGINS` | tokenless access from local Host and Origin is enabled. Additional browser origins require an owner token. |
| `SLACK_SIGNING_SECRET`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN` (Socket Mode), `HELM_SLACK_OWNER_ID` | Slack off |
| `GITHUB_WEBHOOK_SECRET`, `HELM_GITHUB_REVIEWER_LOGIN` | GitHub off. Set the reviewer's GitHub login to let its authenticated comments update the automated review gate. |
| `HELM_MODEL_PRICING` | JSON overrides for the USD/MTok table |

Model credentials are never stored in the replicated data. Each role's `modelConfig.apiKeyEnvOrRef` points at `env:VAR` or at `secret:name`. Named secrets live in `<data>/secrets.json` (mode 0600) and are set through the `secrets.set` RPC.

## Endpoints

| Route | Auth | Contract |
|---|---|---|
| `GET /health`, `GET /api/health` | public subset; full details with owner auth | pod, version, uptime, active runs, browser, peers, anchor |
| `POST /api/rpc` | owner | `RpcRequest` → `RpcResponse` for all protocol `RpcMethods`, plus the daemon methods below |
| `GET /ws/events` (desktop), `GET /ws` (mobile) | owner (loopback, bearer header, or `?token=`) | `HelmServerFrame` hello, then `subscribe {topics, sinceSeq}` with replay; `rpc` frames; heartbeat every 25 s |
| `GET /api/events/stream` | owner | SSE. `data:` is the `HelmServerFrame` event frame, `id:` is its seq. Takes `Last-Event-ID` or `?sinceSeq=`, and `?topics=a,b`. |
| `POST/GET/DELETE /mcp` | owner; optional `X-Helm-Role` adds policy gating | MCP Streamable HTTP (JSON responses), `helm_*` tools |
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

- Agents and tools: `run.dispatch`, `runs.get`, `runs.stats`, `decisions.next`, `tasks.move`, `tools.list`, `tools.call`
- Browser: `browser.status`, `browser.tabs`, `browser.action`, `browser.takeover`, `browser.revoke`, `browser.stop_all`, `browser.pairing`
- MCP and CLIs: `mcp.servers.list`, `mcp.servers.register`, `mcp.servers.remove`, `mcp.tools.list`, `mcp.tools.call`, `cli.list`, `cli.register`, `cli.run`
- Import and learning: `importer.helm_v1`, `learner.run`
- Android: `android.commands.enqueue`, `android.commands.list`
- Mesh: `mesh.status`, `mesh.sync`, `mesh.peers.add`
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
- **Browser** (`src/browser`) supports three modes: `user-chrome` uses the extension hub, `managed-pod` uses Playwright (only when it is installed), and `auto` tries both. When neither is available locally, the request fails over to a peer advertising the needed capability. During a human takeover the router returns `humanTakeover: true` and does not fail over.

## Client contract notes

- Desktop accepts an owner token in the Pod connection dialog and uses it for RPC and `/ws/events`. Local Host and Origin can use tokenless loopback access when enabled.
- Mobile web cannot send headers on a WebSocket, so `/ws` also accepts `?token=`.
- `message.delta.messageId` matches the `id` of the final `message.created`, which is what the desktop store needs to close the streaming bubble.
- Daily allowance budgets are spent on the pod that issued the allowance. Agent CLI subprocesses use the `payments_auth_secrets` policy because they inherit the daemon user's access.
