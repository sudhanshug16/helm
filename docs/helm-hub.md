# Helm Hub & Coding CLI Setup

Helm Hub is a self-hosted team gateway for sharing AI subscriptions and API providers with per-user rolling budgets, live subscription quota visibility, and zero-config routing for local coding CLIs.

## Provider URLs (`/p/<type>` and `/p/<slug>`)

Claude, Codex and Antigravity each have one shared pool of accounts on the Hub at `/p/claude`, `/p/codex`, and `/p/antigravity`. The Hub balances new chats across accounts in the pool and keeps a chat on the account that answered it last (using `x-helm-chat` from Helm or the CLI's session header). OpenAI-compatible servers keep one row per server at `/p/<slug>`:

| Provider type | Endpoint | Wire protocol | Intended CLI / clients |
| --- | --- | --- | --- |
| `claude` | `https://<hub>/p/claude` | Anthropic Messages (`/v1/messages`, `/v1/models`) | Claude Code (`claude`), Anthropic SDKs |
| `codex` | `https://<hub>/p/codex/v1` | OpenAI Responses (`/v1/responses`, `/v1/models`) | Codex CLI (`codex`), OpenAI Responses SDKs |
| `antigravity` | `https://<hub>/p/antigravity` | Gemini REST (`/v1beta/models/...`, `/v1beta/models`) | Antigravity CLI (`agy`), Gemini CLI / SDKs |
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

What `helm hub setup` wrote for your terminal does not count as a login of this computer, unless you chose the last one.

Helm routes each harness and direct API call to the Hub's pool for that type (`/p/claude` for Claude Code and the Anthropic API, `/p/codex` for Codex and the OpenAI API, `/p/antigravity` for Antigravity, Gemini CLI and the Gemini API), sending `x-helm-chat: <thread id>` only to the connected Hub so follow-ups and cross-computer handovers keep the same account and prompt cache. When none is there, one is paused, every account is resting, or a budget is used up, the chat says so (with the time to try again). On a computer without any harness Helm starts with Claude through the Anthropic API. As long as nobody has chosen another model there, and the Hub has no Claude for the person, OpenAI's or else Gemini's best model answers instead. The model button in the chat shows that one, and says which model it stands in for. OpenCode runs with its own login only.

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

### 1. Invite people

An admin makes an invite link on the Hub dashboard, under **People**, and sends it. The link opens a page with the right download and a button that opens Helm. Helm asks once, connects, and adds what the company's template has: sites, connectors, habits and skills. If the template has tools that run a command on the computer, Helm names each command before the person agrees. **Settings → Helm Hub** then shows the company's AI accounts, whether agents on this computer use them, and what is left to do, such as signing in to a connector.

- **Phone, or another computer:** in Helm on a computer that has joined, press **Settings → Helm Hub → Your devices → Add a device**. Point the phone's camera at the code, or open the link on the other computer. The phone works through the person's always-on container.
- **Always-on container:** starts by itself once the Hub has a server for containers (**Cloud Pods** tab). One that an admin removed stays off until someone asks for it: with **Provision Cloud Pod** in Settings or on the dashboard, or by joining with a phone. If its server does not answer, the container stays on the list with an error; the dashboard then asks whether that server is gone for good.
- **People** also shows who has joined, who is active and what each person spends, never what someone wrote.

How links, keys and accounts work, and what happens when somebody leaves, is under [Accounts, devices and invites](#accounts-devices-and-invites).

### 2. Log in with the `helm` CLI

Install the CLI first ([docs/installation.md](installation.md#cli--daemon-only--headless-linux)). You do **not** need `helm d` running.

```sh
# With an invite link, from your admin or from another of your devices. Keep the quotes.
# When helmd runs on this computer, it joins and takes the company's template; otherwise it does both when it starts.
# It asks first when the template runs commands on this computer, or the computer moves to another account (--yes to skip).
# If the template has other commands by the time helmd starts, helmd leaves it for you to apply under Settings, Helm Hub.
helm hub login 'https://hub.example.com/join#...'

# With a key you made for this device in the Hub dashboard, under Your account. A helmd that runs takes the key, and
# leaves the template for you to apply in Settings; otherwise this asks about its commands too.
helm hub login --url https://hub.example.com --key <your-hub-api-key>

# Admin who will also add providers & connect OAuth accounts
helm hub login --url https://hub.example.com --key <your-hub-api-key> --admin-key hka_...
```

Check your connection, live 5h/weekly USD spend, available providers, and detected local CLIs:

```sh
helm hub status
helm hub providers --stats
```

### 3. Add providers & connect OAuth subscriptions (admins)

You can manage providers either from the **Hub Dashboard** (`https://<hub>/dashboard#providers`) or from the CLI:

```sh
# Ensure the pooled subscription providers (one per type)
helm hub provider add claude
helm hub provider add codex
helm hub provider add antigravity

# OpenAI-compatible API provider (e.g. OpenRouter, Groq, Fireworks, vLLM)
helm hub provider add openai_compatible openrouter \
  --base-url https://openrouter.ai/api/v1 \
  --api-key sk-or-...
```

Connect one or more subscription accounts to any OAuth provider (multiple accounts balance new chats and automatically fail over on upstream HTTP `429` with per-model-group cooldowns):

```sh
# Workstation with a browser (captures localhost callback automatically)
helm hub auth claude
helm hub auth codex
helm hub auth antigravity

# Headless Linux / SSH session (prints URL, prompts you to paste callback URL or code#state)
helm hub auth claude --no-browser
```

#### Company API keys

A `claude` or `codex` provider holds Anthropic or OpenAI API keys next to its subscriptions, behind the same address. Add them in the Dashboard, or:

```sh
helm hub add-key claude --label "Company"      # asks for the key; or pipe it in
helm hub provider first claude api_key         # used first: subscription (default) or api_key
helm hub user accounts dev@example.com api_key # may use: any (default), subscription or api_key
```

- The kind that is used first serves every request until none of its accounts is left; then the other kind takes over.
- A user who may use only one kind never gets the other. Moving everybody to API keys changes nothing on their computers. It also covers the Hub's own vendor keys behind `/proxy/llm` and `/proxy/dictation`.
- `/proxy/dictation` serves only what dictation needs. Turning speech into text (audio transcription at OpenAI and Groq, Sarvam, and Gemini's transcribe models) stays open to a user who may use only subscriptions or whose USD budget is used up. Polishing the text, or dictating with a general Gemini model, does not: such a user gets the text as it was heard, and must pick a transcribe model for Gemini.
- Usage, budgets, failover and pauses are the same for both. With a key, the request goes to the public API as the client wrote it, without the headers and changes a subscription needs, and model lists come from the public API.
- A key without credit is treated like a subscription at its limit: the next account takes over, and the key is tried again after ten minutes.
- A key is never shown again after it was saved.

Everybody shares these accounts, so the Hub only passes on requests that are answered and counted at once: messages, responses, chat completions, embeddings, images, audio and model lists. Batches, files, stored responses and background responses belong to the account and not to a person, so the Hub refuses them.

A streamed answer says only at its end what it used. So when a client hangs up, for example because somebody pressed Stop, the Hub reads that one answer to its end (for 10 minutes at most) and counts all of it. For streamed chat completions the Hub asks the vendor for the usage when the client did not; the client does not see that. An OpenAI-compatible server that ignores this request (`stream_options.include_usage`) is still counted as nothing.

> **Antigravity OAuth defaults:** Antigravity ships with built-in Consumer and Unified desktop OAuth defaults (zero setup). If you ever need custom Google OAuth client credentials, pass `--client-id` / `--client-secret` on `helm hub provider add antigravity`, edit the provider in the Dashboard, or set `HELM_HUB_ANTIGRAVITY_CLIENT_ID` / `HELM_HUB_ANTIGRAVITY_CLIENT_SECRET` on the Hub server.

### 4. Configure local coding CLIs (`helm hub setup`)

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

Pass `--provider <slug>` for `openai` if you have multiple OpenAI-compatible servers (e.g., `helm hub setup openai --provider openrouter`). Claude, Codex, and Antigravity each use their single pooled address (`/p/claude`, `/p/codex/v1`, `/p/antigravity`). When `helm hub setup` updates your shell profile (`~/.bashrc`, `~/.zshrc`, or `~/.config/fish/config.fish`), reload your current terminal (e.g., `source ~/.bashrc`) or open a new shell before running `agy` or OpenAI-compatible tools.

#### What `helm hub setup` changes (and backs up)

| Tool | Files / env managed | How it routes |
| --- | --- | --- |
| **Claude Code (`claude`)** | `~/.claude/settings.json` (`env.ANTHROPIC_BASE_URL`, `env.ANTHROPIC_AUTH_TOKEN`, `env.ANTHROPIC_API_KEY=""`) and `~/.claude.json` (`hasCompletedOnboarding: true`) | Routes directly to `https://<hub>/p/claude`. Run `claude /logout` if Claude warns about an existing local OAuth session. |
| **Codex (`codex`)** | `~/.codex/config.toml` (`model_provider = "helm"` + managed `# >>> helm-hub >>>` `[model_providers.helm]` block with `wire_api = "responses"`) | Routes Responses API & live `/models` directly to `https://<hub>/p/codex/v1`. |
| **Antigravity (`agy`)** | `~/.gemini/antigravity-cli/settings.json` (`modelProvider: "gemini"`) + managed `# >>> helm-hub >>>` block in your shell profile (`GEMINI_API_KEY` and `GOOGLE_GEMINI_BASE_URL`; pass `--no-shell` to print instead) | Uses `agy`'s native model catalog routed through `https://<hub>/p/antigravity` with `x-goog-api-key`. Run `source ~/.bashrc` (or `~/.zshrc`) or open a new shell right after setup so the current terminal picks up the env vars. |
| **OpenAI-compatible / OpenCode** | Managed `# >>> helm-hub-openai >>>` block in your shell profile (`OPENAI_BASE_URL=https://<hub>/p/<slug>/v1` and `OPENAI_API_KEY=<your-hub-api-key>`; pass `--no-shell` to print instead) | Works with OpenCode (configure a custom OpenAI-compatible provider pointing at `https://<hub>/p/<slug>/v1` with your Hub API key) and any OpenAI SDK. |

When this computer joins the Hub again with a new link, the files above and `~/.helm/hub-cli.json` get its new key, where Helm wrote an old one of the same person. Nothing else in them changes. `helm hub login` names a file whose key the Hub does not know.

Where a file written by `helm hub setup` still holds an old `/p/<old-slug>` address of the same Hub, `helmd` updates only that address to `/p/<type>` once in place (keeping comments, formatting and permissions). Files Helm did not write are left alone; old addresses continue routing into the pool on the Hub. `openai` is left as it is, because those servers are separate.

Helm itself never takes a Hub key from `OPENAI_API_KEY` or `GEMINI_API_KEY` for a key of the vendor, so it is not sent to OpenAI or Google. It knows one by its `hk_`, by being a key that Helm, `helm hub login` or `helm hub setup` has on this computer, and by a Hub's address (`…/p/<slug>`) in `OPENAI_BASE_URL` or `GOOGLE_GEMINI_BASE_URL` beside it.

#### Clean rollback (`helm hub unsetup`)

`helm hub setup` records your previous values in `~/.helm/cli-tools-state.json`. Revert cleanly anytime:

```sh
helm hub unsetup antigravity
helm hub unsetup all --dry-run
helm hub unsetup all
```

---

## Per-user rolling budgets & team usage

In **Hub Dashboard → People**, admins can set per-user spend guardrails:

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

## Bringing back a synced file

The Hub keeps what was replaced or deleted in the synced Cloud folder for 30 days: the newest 20 versions of a file, and all of them together up to the user's storage quota. There is no screen for it yet; use your Hub API key:

```bash
curl -H "Authorization: Bearer $KEY" "https://<hub>/api/sync/files/versions?namespace=workspace"                                  # all, or add &path=notes/plan.md
curl -X POST -H "Authorization: Bearer $KEY" "https://<hub>/api/sync/files/restore?namespace=workspace&path=notes/plan.md&version=3"  # every device gets it at its next sync
```

---

## Durable webhooks, schedules and events

Incoming Slack, GitHub and custom webhooks terminate at Helm Hub (`/webhooks/<id>`), never directly at a pod. The Hub stores each event durably until one of the user's computers records the turns it starts and confirms them:

- The leading online computer polls `GET /api/events/poll`, syncs ops with the Hub, creates the matching schedule/event turns or linked-chat turns (`startOnce` with deterministic ids), syncs again, and only then calls `POST /api/events/done`.
- If that computer dies or disconnects before confirming, another computer polls the same events and writes the same turn ids — nothing is lost and nothing starts twice. Completed events are kept for 30 days (`done_at`) and then pruned.
- Scheduled times and reminders are claimed through the Hub's `RunKeeper`, so exactly one online computer runs each due turn even across network splits or Hub restarts.
- Automations do not trigger themselves on cron or webhooks; create a schedule or event trigger in Helm and have the agent run the automation during its turn.

---

## Accounts, devices and invites

**Getting in.** An admin invites you and sends you the link. It works once, within 7 days. Open it on your own computer: its page opens Helm, which trades the link for a key of its own. You can also paste the link in Helm under **Settings → Helm Hub**, or give it to `helm hub login`. Who only needs the dashboard can sign in that browser on the page instead. The key goes to your device only: no admin ever sees one or can make one for you. If the link says it was already used and that was not you, tell your admin at once: somebody else has a key to your account.

The part of a link after the `#` is the secret. Browsers do not send it along, so it is in no server's log. A newer link for the same person ends the one before.

**Whose chats a computer holds.** A Helm that already holds one person's chats does not take a link of someone else on the same Hub, whatever address the link has: every Hub has an ID of its own and says it. Nor does it take an `http://` link to a Hub it reaches over `https://`. A link to another Hub says first which account this computer leaves. Only links are checked this way, not a key that somebody enters by hand.

**One key per device.** Every computer, phone or tool has a key of its own, with a name and when it was last used. In Helm (**Settings → Helm Hub → Your devices**) or in the dashboard (**Your account**) you can:

- add a device, with a link that works once within an hour; Helm also shows it as a code for a phone
- sign out a device you lost or gave away; its key stops at once and for good, what it has open is cut, a link it made for another device stops too, and it no longer syncs with your other computers

An admin sees the names of your devices and can sign one out too. A signed-out device shows why. What was already copied to it stays on it: the Hub cannot wipe a computer. If it was stolen, also change the passwords and keys you had in Helm's secrets, and sign out devices in the list that you do not know: whoever had it could add one before you signed it out.

Your cloud container has a key of its own. It never has admin rights, also when you are an admin, and it cannot add or sign out devices. Anybody who can open a terminal in the container can read that key, so it stops with every device you sign out. The container then starts anew with another key: agents that run in it stop, also in the middle of their work, and its files stay, with the sessions and logins of Claude and Codex. Programs you installed in it are gone. If its cloud host does not answer, the Hub tries again every minute. With no device left, the container stays off until you sign in again. Whoever had a lost device could also have changed files or automations in the container, and the Hub does not undo that: look through them if the device was stolen.

**You lost every device.** An admin can **Reset** your account. All keys stop, the cloud container stops, and there is a new invite for you. Your data stays. Devices that still run are told about the reset.

**The log.** Under **Your account** you see what was done to your account, when and by whom: invites, devices signed in and out, resets, changed limits, your container stopped or started. Admins have an **Audit log** of everything admins changed on the Hub.

**Leaving the company.** When an admin disables an account, its keys, open connections, running agents in the cloud container, AI accounts of the company, webhooks, and public clip and debug links stop at once. If the cloud host does not answer, the Hub tries again every minute, and the container's key has stopped anyway. The data stays for 30 days, in case it was a mistake, and is then deleted: chats, files with their kept versions, secrets, clips, automations, webhooks, issue reports and the cloud container with its files, on every cloud host that has some, also from a container that was deleted earlier. An admin can also delete it at once. If a cloud host does not answer, the account stays disabled and the Hub tries again every minute; an admin can still enable it between two tries, but part of the data may be gone. While a deletion runs, nobody can enable the account. What stays is what the account spent, under an id without a name, and the audit log, which has the email address. Backups of the server are not touched. Helm on the person's own computers keeps what it has there.

## What the people who run the Hub can still read

Data on the Hub is **not** end-to-end encrypted. Do not put anything in Helm that the people who run your Hub's server must not see.

**Whoever has access to the server**, its disk, its backups, its file storage or a cloud host can read, for every user:

- all synced chats, tasks and notes
- all synced files and attachments, and everything in the cloud containers
- all synced secrets: they are stored encrypted, but the key to them is in the same database
- clips, debug links, personal automations, what webhooks received, and issue reports
- the prompts and answers of models used through the Hub, while they pass through; the Hub does not store them, only the model, token counts, time and cost

They could also make themselves a key in the database, or change the Hub's program.

**An admin without access to the server** cannot open your chats, files, secrets, clips, personal automations, webhooks or container. They see:

- your name, email address, limits, device names and when each was last used
- what you spent, on which models and when
- how your automations ran, how often and how long, without error texts
- the issue reports you sent, with what you attached

An admin still has ways to reach more, so give the role only to people you would trust with it:

- They can reset an account and open the new invite themselves. That signs out all of the person's devices, and the person sees it in their log.
- What they push to the shared automations runs on everybody's computers. Only admins can push there.
- The company's template (**Master Template** in the dashboard) can hold tools that are commands. Each computer that joins, or on which somebody presses **Apply / Sync Template**, adds them and runs them with that person's rights. Helm and `helm hub login` name the commands before the person agrees, **Settings → Helm Hub** lists them, a template that has others by the time it is applied is not taken until the person has seen those, and the audit log entry for a saved template has them in full.
- They choose the providers' addresses, so where prompts go.

Each of these is in the audit log, under the admin's name. The server's own admin key can also add cloud hosts, which get the keys of the containers they run. It belongs to no person, so the log cannot say who used it: keep it for setting up, and give people their own admin accounts.

Synced data can be kept off the Hub: turn off **Sync data & secrets via Hub** in Helm's settings on every computer. What was synced before stays on the Hub until it is deleted there.

---

## Self-hosting Helm Hub

See [deploy/hub/README.md](../deploy/hub/README.md) to run Helm Hub with Docker Compose behind TLS (Caddy/nginx).
