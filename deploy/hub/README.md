# Self-Hosting Helm Hub (Docker)

Helm Hub is a self-hosted team server providing:
- **Built-in native providers (`/p/<slug>`):** OAuth pools for **Claude**, **Codex**, and **Antigravity** plus **OpenAI-compatible** API providers (OpenRouter, Groq, vLLM, etc.), with multi-account 429 failover, live quota stats, and zero-cache live model discovery.
- **Per-user budgets & bird's-eye usage:** rolling 5-hour and weekly (7-day) USD spend limits (HTTP `429` + `Retry-After`), optional monthly limits, and team usage analytics (no prompt/response payload logging).
- **Helm integration:** user & API key management (auto-generated `hk_…` or custom exact API keys), direct dictation & LLM proxy (Sarvam / Groq / OpenAI / Anthropic / Gemini / OpenRouter), Clips sharing, each user's own signed webhooks, shared automations Git smart-HTTP server, Master Template onboarding, and `/dashboard`.

## Service

`deploy/hub/docker-compose.yml` runs a single self-contained `helm-hub` container:

| Service | What it does | Exposed |
| --- | --- | --- |
| `helm-hub` | Team server, built-in `/p/<slug>` providers, direct `/proxy/llm/*` & `/proxy/dictation/*`, webhooks, Git smart-HTTP, `/dashboard` | `${HELM_HUB_PORT:-4343}` on host (recommended: bind `127.0.0.1:4343` behind Caddy/nginx TLS) |

## 1. Configure

```sh
cd deploy/hub
cp .env.example .env
```

Key `.env` variables:
- `HELM_HUB_PUBLIC_URL` — public HTTPS URL behind your reverse proxy (e.g. `https://hub.example.com`)
- `HELM_HUB_PORT` — host port binding (e.g. `127.0.0.1:4343` when behind Caddy/nginx on the same box)
- `HELM_HUB_ADMIN_KEY` — optional; if empty, generated on first boot into `/data/admin-key.txt` (mode `0600`)
- Direct vendor keys *(optional)*: `SARVAM_API_KEY`, `GROQ_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` (for `/proxy/dictation/*` or direct `/proxy/llm/*`)
- Custom Antigravity OAuth client *(optional — built-in desktop defaults work out of the box)*: `HELM_HUB_ANTIGRAVITY_CLIENT_ID` / `HELM_HUB_ANTIGRAVITY_CLIENT_SECRET`

> **Reverse proxy (TLS):** Configure your reverse proxy (Caddy/nginx) with streaming flush enabled (`flush_interval -1` in Caddy, `proxy_buffering off` in nginx) and disable idle read timeouts so long-thinking SSE streams never time out. If using Cloudflare DNS, prefer DNS-only (`proxied: false`) so long streams don't hit Cloudflare's 100s timeout.

## 2. Start

```sh
docker compose up -d --build
docker compose ps                                      # helm-hub should become "healthy"
docker compose exec helm-hub cat /data/admin-key.txt   # bootstrap admin key
```

## 3. Add providers, OAuth accounts, users & budgets

1. Open `${HELM_HUB_PUBLIC_URL}/dashboard` and sign in with the admin key.
2. **Providers tab:** Add providers (`claude`, `codex`, `antigravity`, or `openai_compatible`) with explicit slugs (e.g. `/p/claude-team`, `/p/codex-main`, `/p/agy-main`, `/p/openrouter`).
3. **Connect OAuth accounts:** Click **Connect OAuth Account** on each subscription provider card, or run `helm hub auth <slug>` (add `--no-browser` on headless machines) from the CLI. Add multiple accounts per provider for automatic 429 failover.
4. **Users & keys tab:** Create team members, set optional **5h USD**, **Weekly (7d) USD**, and **Monthly USD** limits, and issue auto-generated `hk_…` keys or named custom exact API keys.
5. **Usage tab:** Monitor team token usage, 5h/weekly budget utilization bars, and live subscription quota health.

## 4. Connect clients

- **Coding CLIs (`claude`, `codex`, `agy`, OpenCode / OpenAI SDKs):** See [docs/helm-hub.md](../../docs/helm-hub.md) (`helm hub login` + `helm hub setup`).
- **Helm:** Open **Settings → Helm Hub**, paste `${HELM_HUB_PUBLIC_URL}` and the user's API key, and enable LLM / dictation proxying as desired.

## Operations

- **Data volume:** `helm-hub-data` (`/data`) holds `hub.db`, `admin-key.txt`, Clips, and automation Git repos. Back it up before upgrades:
  ```sh
  docker run --rm -v helm-hub_helm-hub-data:/data -v /tmp:/backup alpine tar czf /backup/helm-hub-data.tgz -C /data .
  ```
  After putting a backup back, synced files that changed since stay on the devices: they go to the Hub again, or are kept as a `.conflict-` copy beside the backup's version. Files deleted since the backup come back. Let every device sync soon after: one that stays offline until others have changed the same file more often than it had been before takes theirs, without a copy of its own.
- **Upgrade:** `git pull && docker compose up -d --build helm-hub`
- **To database version 13 (webhooks of one user each):** back up first; there is no way back but the backup. On its first start the Hub drops the old webhooks with their secrets, the events still queued, and who had taken them. Users, keys, clips, providers, usage, repos and synced data stay. The addresses `/webhooks/<name>`, `/hooks/<token>` and `/hooks/org/<token>` answer 404 from then on, and `HELM_HUB_ORG_HOOK_TOKEN` is no longer read. Helm apps from before this version call the Hub not connected and get no events until they are updated.
- **To database version 14 (synced files):** update the Hub and every Helm together. Until both are new, files and chat attachments don't sync between them, in either direction, and Settings → Helm Hub on that computer says which side to update; chats and secrets do. Nothing is dropped. The first sync of each device after the update deletes nothing: a file deleted just before comes back, and one that differs is kept as a `.conflict-` copy.
- **To database version 15 (Cloud Pods):** update the Cloud Pod Agent on each host together with the Hub. Every Cloud Pod counts as stopped until its owner next uses it, and is then set up again on its files; see [deploy/cloud-pods/README.md](../cloud-pods/README.md) for what an old container had outside them.
- **Logs:** `docker compose logs -f --tail=100 helm-hub`
