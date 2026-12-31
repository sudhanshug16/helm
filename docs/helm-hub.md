# Helm Hub & Coding CLI Setup

Helm Hub is a self-hosted team gateway for sharing AI subscriptions and API providers with per-user rolling budgets, live subscription quota visibility, and zero-config routing for local coding CLIs.

## Explicit provider URLs (`/p/<slug>`)

Every provider you add in Helm Hub gets its own explicit URL so there is never ambiguity about which subscription pool or API vendor a tool is hitting:

| Provider type | Explicit endpoint | Wire protocol | Intended CLI / clients |
| --- | --- | --- | --- |
| `claude` | `https://<hub>/p/<slug>` | Anthropic Messages (`/v1/messages`, `/v1/models`) | Claude Code (`claude`), Anthropic SDKs |
| `codex` | `https://<hub>/p/<slug>/v1` | OpenAI Responses (`/v1/responses`, `/v1/models`) | Codex CLI (`codex`), OpenAI Responses SDKs |
| `antigravity` | `https://<hub>/p/<slug>` | Gemini REST (`/v1beta/models/...`, `/v1beta/models`) | Antigravity CLI (`agy`), Gemini CLI / SDKs |
| `openai_compatible` | `https://<hub>/p/<slug>/v1` | OpenAI Chat / Responses (`/v1/*`) | OpenCode (`opencode`), OpenRouter / Groq / vLLM / any OpenAI-compatible tool |

> Legacy `/proxy/llm/<provider>/*` and `/proxy/dictation/<provider>/*` routes remain live for Helm's own LLM & dictation proxy and enforce the same per-user USD budgets, except for turning speech into text (see [Company API keys](#company-api-keys)).

---

## Agents in Helm need no setup

Once a computer is connected to the Hub (**Settings → Helm Hub**), the agents Helm runs there use the Hub's accounts by themselves. Helm starts Claude Code, Codex and Gemini CLI with the Hub's address and the person's Hub key in the environment of that one process, and sends direct API calls and its own background requests the same way. It writes nothing to `~/.claude`, `~/.codex` or `~/.gemini`, and the key is never in a process's arguments. Commands that Codex and Gemini CLI run do not get the key. Gemini CLI also gets a temporary system settings file (without the key), because a Google sign-in named in its own settings would win over the Hub.

**Settings → Helm Hub → AI accounts** decides, for each computer:

| Choice | What happens |
| --- | --- |
| Its own logins, then the Hub (default) | A harness that is signed in here uses that login. The Hub is used where there is none, or the vendor refuses it. |
| The Hub, then its own logins | The Hub is used first, and the computer's login when the Hub cannot help. |
| Only its own logins | The Hub's accounts are never used here. |

Helm picks the provider by its type (`claude` for Claude Code and the Anthropic API, `codex` for Codex and the OpenAI API, `antigravity` for Gemini CLI and the Gemini API), the first one the person may use that is ready. When none is there, one is paused, or a budget is used up, the chat says so. Antigravity's own CLI (`agy`) and OpenCode can only be pointed at another address in their settings files, so Helm runs them with their own login only.

Each pod tells the others which harnesses it can run, and by whose login (`capabilities.harnesses`).

---

## Zero-cache live model discovery

Helm Hub does **not** maintain a static model whitelist or require a Hub upgrade when labs launch new models:

- **Inference requests:** Every model string sent by your CLI (`claude-opus-5-6`, `gpt-6.3-astra`, `gemini-4-neon`, etc.) is forwarded straight upstream untouched. Unknown model IDs fall back cleanly to per-provider default estimates in `packages/hub/src/pricing.ts` for budget accounting.
- **Model listing (`GET /models`, `/v1/models`, `/v1beta/models`):** Forwarded **live upstream on every call** with zero caching:
  - **Claude:** live `GET https://api.anthropic.com/v1/models`
  - **Codex:** live `GET https://chatgpt.com/backend-api/codex/models` (passes ChatGPT's raw catalog untouched when `codex` CLI sends `?client_version=...`; adapts live to OpenAI `{ object: "list", data: [...] }` for generic OpenAI clients)
  - **Antigravity:** live `POST v1internal:fetchAvailableModels` (plus dynamic effort-suffix resolution on `:streamGenerateContent` so `agy` sending bare model names like `gemini-4-neon` with `thinkingLevel: "HIGH"` automatically resolves to `gemini-4-neon-high` without hardcoded model lists)
  - **OpenAI-compatible:** live `GET <baseUrl>/models`
- Discovery `GET /models` calls do not pollute your Usage logs with 0-token rows.

---

## Step-by-step setup

### 1. Log in with the `helm` CLI

Install the CLI first ([docs/installation.md](installation.md#cli--daemon-only--headless-linux)). You do **not** need `helm d` running.

```sh
# Regular team member (personal hk_... or custom API key from Hub Dashboard → Users & keys)
helm hub login --url https://hub.example.com --key <your-hub-api-key>

# Admin who will also add providers & connect OAuth accounts
helm hub login --url https://hub.example.com --key <your-hub-api-key> --admin-key hka_...
```

Check your connection, live 5h/weekly USD spend, available providers, and detected local CLIs:

```sh
helm hub status
helm hub providers --stats
```

### 2. Add providers & connect OAuth subscriptions (admins)

You can manage providers either from the **Hub Dashboard** (`https://<hub>/dashboard#providers`) or from the CLI:

```sh
# Subscription OAuth providers
helm hub provider add claude claude-team
helm hub provider add codex codex-main
helm hub provider add antigravity agy-main

# OpenAI-compatible API provider (e.g. OpenRouter, Groq, Fireworks, vLLM)
helm hub provider add openai_compatible openrouter \
  --base-url https://openrouter.ai/api/v1 \
  --api-key sk-or-...
```

Connect one or more subscription accounts to any OAuth provider (multiple accounts automatically fail over on upstream HTTP `429` with `Retry-After` cooldowns):

```sh
# Workstation with a browser (captures localhost callback automatically)
helm hub auth claude-team
helm hub auth codex-main
helm hub auth agy-main

# Headless Linux / SSH session (prints URL, prompts you to paste callback URL or code#state)
helm hub auth claude-team --no-browser
```

#### Company API keys

A `claude` or `codex` provider holds Anthropic or OpenAI API keys next to its subscriptions, behind the same address. Add them in the Dashboard, or:

```sh
helm hub add-key claude-team --label "Company"      # asks for the key; or pipe it in
helm hub provider first claude-team api_key         # used first: subscription (default) or api_key
helm hub user accounts dev@example.com api_key      # may use: any (default), subscription or api_key
```

- The kind that is used first serves every request until none of its accounts is left; then the other kind takes over.
- A user who may use only one kind never gets the other. Moving everybody to API keys changes nothing on their computers. It also covers the Hub's own vendor keys behind `/proxy/llm` and `/proxy/dictation`.
- `/proxy/dictation` serves only what dictation needs. Turning speech into text (audio transcription at OpenAI and Groq, Sarvam, and Gemini's transcribe models) stays open to a user who may use only subscriptions or whose USD budget is used up. Polishing the text, or dictating with a general Gemini model, does not: such a user gets the text as it was heard, and must pick a transcribe model for Gemini.
- Usage, budgets, failover and pauses are the same for both. With a key, the request goes to the public API as the client wrote it, without the headers and changes a subscription needs, and model lists come from the public API.
- A key without credit is treated like a subscription at its limit: the next account takes over, and the key is tried again after ten minutes.
- A key is never shown again after it was saved.

Everybody shares these accounts, so the Hub only passes on requests that are answered and counted at once: messages, responses, chat completions, embeddings, images, audio and model lists. Batches, files, stored responses and background responses belong to the account and not to a person, so the Hub refuses them.

> **Antigravity OAuth defaults:** Antigravity ships with built-in Consumer and Unified desktop OAuth defaults (zero setup). If you ever need custom Google OAuth client credentials, pass `--client-id` / `--client-secret` on `helm hub provider add antigravity`, edit the provider in the Dashboard, or set `HELM_HUB_ANTIGRAVITY_CLIENT_ID` / `HELM_HUB_ANTIGRAVITY_CLIENT_SECRET` on the Hub server.

### 3. Configure local coding CLIs (`helm hub setup`)

Only for CLIs you start yourself, outside Helm. Agents in Helm do not need it.

Configure one tool, all detected tools, or preview changes first with `--dry-run`:

```sh
helm hub setup all --dry-run          # preview exact file changes
helm hub setup claude                 # updates ~/.claude/settings.json
helm hub setup codex                  # updates ~/.codex/config.toml
helm hub setup antigravity            # updates ~/.gemini/antigravity-cli/settings.json + shell profile (default)
helm hub setup openai                 # writes OPENAI_BASE_URL + OPENAI_API_KEY exports to shell profile (default)
helm hub setup antigravity --no-shell # skip editing ~/.bashrc / ~/.zshrc and print export lines instead
```

Pass `--provider <slug>` if you have multiple providers of the same type (e.g., `helm hub setup claude --provider claude-team`). When `helm hub setup` updates your shell profile (`~/.bashrc`, `~/.zshrc`, or `~/.config/fish/config.fish`), reload your current terminal (e.g., `source ~/.bashrc`) or open a new shell before running `agy` or OpenAI-compatible tools.

#### What `helm hub setup` changes (and backs up)

| Tool | Files / env managed | How it routes |
| --- | --- | --- |
| **Claude Code (`claude`)** | `~/.claude/settings.json` (`env.ANTHROPIC_BASE_URL`, `env.ANTHROPIC_AUTH_TOKEN`, `env.ANTHROPIC_API_KEY=""`) and `~/.claude.json` (`hasCompletedOnboarding: true`) | Routes directly to `https://<hub>/p/<slug>`. Run `claude /logout` if Claude warns about an existing local OAuth session. |
| **Codex (`codex`)** | `~/.codex/config.toml` (`model_provider = "helm"` + managed `# >>> helm-hub >>>` `[model_providers.helm]` block with `wire_api = "responses"`) | Routes Responses API & live `/models` directly to `https://<hub>/p/<slug>/v1`. |
| **Antigravity (`agy`)** | `~/.gemini/antigravity-cli/settings.json` (`modelProvider: "gemini"`) + managed `# >>> helm-hub >>>` block in your shell profile (`GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL`; pass `--no-shell` to print instead) | Uses `agy`'s native model catalog routed through `https://<hub>/p/<slug>` with `x-goog-api-key`. Run `source ~/.bashrc` (or `~/.zshrc`) or open a new shell right after setup so the current terminal picks up the env vars. |
| **OpenAI-compatible / OpenCode** | Managed `# >>> helm-hub-openai >>>` block in your shell profile (`OPENAI_BASE_URL=https://<hub>/p/<slug>/v1` and `OPENAI_API_KEY=<your-hub-api-key>`; pass `--no-shell` to print instead) | Works with OpenCode (configure a custom OpenAI-compatible provider pointing at `https://<hub>/p/<slug>/v1` with your Hub API key) and any OpenAI SDK. |

#### Clean rollback (`helm hub unsetup`)

`helm hub setup` records your previous values in `~/.helm/cli-tools-state.json`. Revert cleanly anytime:

```sh
helm hub unsetup antigravity
helm hub unsetup all --dry-run
helm hub unsetup all
```

---

## Per-user rolling budgets & team usage

In **Hub Dashboard → Users & keys**, admins can set per-user spend guardrails:

- **Accounts** — subscriptions and API keys, or only one of them
- **5-hour rolling USD limit (`limit5hUsd`)** — matches subscription 5-hour windows
- **Weekly (7-day) rolling USD limit (`limitWeeklyUsd`)** — matches weekly subscription caps
- **Optional monthly USD limit (`limitMonthlyUsd`)** & legacy monthly token limit

When a user hits a limit, Helm Hub returns HTTP `429` with `Retry-After` and exact reset timestamps (`x-helm-ratelimit-*` headers) without interrupting other team members.

In **Hub Dashboard → Usage** (and `GET /api/admin/usage/overview` / `GET /api/admin/providers/stats`), admins get a bird's-eye view of:
- Every team member's tokens, estimated USD spend, provider split, and live 5h/weekly budget bars
- Live subscription quota health across connected Claude, Codex, and Antigravity OAuth accounts
- **No request payload monitoring:** Helm Hub meters token counts, latencies, models, and costs — it does not log or inspect prompt/response bodies.

---

## Self-hosting Helm Hub

See [deploy/hub/README.md](../deploy/hub/README.md) to run Helm Hub with Docker Compose behind TLS (Caddy/nginx).
