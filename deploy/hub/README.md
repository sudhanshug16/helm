# Self-Hosting Helm Hub (Docker)

Helm Hub is a self-hosted team server providing:
- **Built-in CLIProxyAPI providers (`/p/<slug>`):** native OAuth pools for **Claude**, **Codex**, and **Antigravity** plus **OpenAI-compatible** API providers (OpenRouter, Groq, vLLM, etc.), with multi-account 429 failover, live quota stats, and zero-cache live model discovery.
- **Per-user budgets & bird's-eye usage:** rolling 5-hour and weekly (7-day) USD spend limits (HTTP `429` + `Retry-After`), optional monthly limits, and team usage analytics (no prompt/response payload logging).
- **Helm Desktop integration:** user & API key management, dictation proxy (Sarvam / Groq / OpenAI), Clips sharing, universal webhooks, shared automations Git smart-HTTP server, Master Template onboarding, and `/dashboard`.

## Services

`deploy/hub/docker-compose.yml` defines:

| Service | What it does | Exposed |
| --- | --- | --- |
| `helm-hub` | Team server, built-in `/p/<slug>` proxy, `/proxy/llm/*` & `/proxy/dictation/*`, webhooks, Git smart-HTTP, `/dashboard` | `${HELM_HUB_PORT:-4343}` on host (recommended: bind `127.0.0.1:4343` behind Caddy/nginx TLS) |
| `cliproxyapi` *(optional legacy)* | External [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) sidecar for legacy `/proxy/llm/*` routing if you still use it alongside built-in `/p/<slug>` providers | `127.0.0.1:${CLIPROXY_PORT:-8317}` (loopback only) |

> **Built-in providers only (recommended for new installs):** You do not need the external `cliproxyapi` container for `/p/<slug>` coding CLIs (`claude`, `codex`, `agy`, OpenCode). To run `helm-hub` standalone without `cliproxyapi`, remove the `cliproxyapi` service and `depends_on`, and leave `HELM_HUB_CLIPROXY_*` unset.

## 1. Configure

```sh
cd deploy/hub
cp .env.example .env
```

Key `.env` variables:
- `HELM_HUB_PUBLIC_URL` — public HTTPS URL behind your reverse proxy (e.g. `https://hub.example.com`)
- `HELM_HUB_PORT` — host port binding (e.g. `127.0.0.1:4343` when behind Caddy/nginx on the same box)
- `HELM_HUB_ADMIN_KEY` — optional; if empty, generated on first boot into `/data/admin-key.txt` (mode `0600`)
- Direct vendor keys *(optional)*: `SARVAM_API_KEY`, `GROQ_API_KEY`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` (for dictation or legacy `/proxy/llm/*`)
- Custom Antigravity OAuth client *(optional — built-in desktop defaults work out of the box)*: `HELM_HUB_ANTIGRAVITY_CLIENT_ID` / `HELM_HUB_ANTIGRAVITY_CLIENT_SECRET`
- If keeping the optional `cliproxyapi` container: copy `cliproxyapi.example.yaml` → `cliproxyapi.yaml` and set matching `CLIPROXY_API_KEY` and `CLIPROXY_MANAGEMENT_KEY` (generated via `openssl rand -hex 32`).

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
4. **Users & keys tab:** Create team members, set optional **5h USD**, **Weekly (7d) USD**, and **Monthly USD** limits, and copy each user's one-time `hk_…` API key.
5. **Usage tab:** Monitor team token usage, 5h/weekly budget utilization bars, and live subscription quota health.

## 4. Connect clients

- **Coding CLIs (`claude`, `codex`, `agy`, OpenCode / OpenAI SDKs):** See [docs/helm-hub.md](../../docs/helm-hub.md) (`helm hub login` + `helm hub setup`).
- **Helm Desktop:** Open **Settings → Helm Hub**, paste `${HELM_HUB_PUBLIC_URL}` and the user's `hk_…` key, and enable LLM / dictation proxying as desired.

## Operations

- **Data volumes:** `helm-hub-data` (`/data`) holds `hub.db`, `admin-key.txt`, `org-hook-token.txt`, Clips, and automation Git repos. Back it up before upgrades:
  ```sh
  docker run --rm -v helm-hub_helm-hub-data:/data -v /tmp:/backup alpine tar czf /backup/helm-hub-data.tgz -C /data .
  ```
- **Upgrade:** `git pull && docker compose up -d --build helm-hub`
- **Logs:** `docker compose logs -f --tail=100 helm-hub`
- **Optional external `cliproxyapi` logins:** If you also run the external `cliproxyapi` service, manage it via `ssh -L 8317:127.0.0.1:8317 you@server` → `http://127.0.0.1:8317/management.html` or `docker compose run --rm -p 127.0.0.1:<port>:<port> cliproxyapi /CLIProxyAPI/CLIProxyAPI --claude-login|--codex-login|--login --no-browser`.
