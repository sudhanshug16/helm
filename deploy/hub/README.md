# Helm Hub on Docker (with CLIProxyAPI)

This folder runs two containers on a private bridge network (`helm-net`):

| Service | What it does | Exposed |
| --- | --- | --- |
| `helm-hub` | Helm's team server: users and API keys, the metered LLM/dictation proxy, webhooks, Git smart-HTTP, `/dashboard` | `${HELM_HUB_PORT:-4343}` on the host |
| `cliproxyapi` | [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (`eceasy/cli-proxy-api:latest`): serves Claude / OpenAI / Gemini APIs from OAuth-logged-in accounts | `127.0.0.1:${CLIPROXY_PORT:-8317}` (loopback only) + `helm-net` |

Helm Desktop users call `helm-hub` with their personal `hk_…` key. For `anthropic`, `openai` and `gemini` LLM calls (set by `HELM_HUB_CLIPROXY_PROVIDERS`), the hub forwards to `http://cliproxyapi:8317` with the shared `CLIPROXY_API_KEY`. Hub guardrails still apply to those calls: `allowedProviders`, `monthlyTokenLimit` (429), SSE streaming and per-user token/cost metering. Dictation (Sarvam / Groq / Whisper), and any provider you leave off the list, goes straight to the vendor with the direct keys in `.env`.

## 1. Configure

```sh
cd deploy/hub
cp .env.example .env
cp cliproxyapi.example.yaml cliproxyapi.yaml
openssl rand -hex 32   # → CLIPROXY_API_KEY in .env  AND  api-keys: in cliproxyapi.yaml
openssl rand -hex 32   # → CLIPROXY_MANAGEMENT_KEY in .env  AND  remote-management.secret-key in cliproxyapi.yaml
```

Also set `HELM_HUB_PUBLIC_URL` to the URL people will use, e.g. `https://hub.example.com` behind your TLS reverse proxy. Add `SARVAM_API_KEY` / `GROQ_API_KEY` if you want dictation.

CLIProxyAPI rewrites `cliproxyapi.yaml`. On first start it replaces the plaintext `secret-key` with a bcrypt hash and records a `server-id`, and it also saves management-UI edits. That is why the file is mounted read-write and why the plaintext management key lives in `.env`. Both `.env` and `cliproxyapi.yaml` are git-ignored.

## 2. Start

```sh
docker compose up -d --build
docker compose ps                                  # helm-hub should become "healthy"
docker compose exec helm-hub cat /data/admin-key.txt   # unless you set HELM_HUB_ADMIN_KEY
```

## 3. Log CLIProxyAPI into your provider accounts (OAuth)

Each login is a one-off container that shares the config and the `cliproxy-auth` volume. It publishes the OAuth callback port on loopback only:

```sh
docker compose run --rm -p 127.0.0.1:54545:54545 cliproxyapi /CLIProxyAPI/CLIProxyAPI --claude-login --no-browser
docker compose run --rm -p 127.0.0.1:1455:1455   cliproxyapi /CLIProxyAPI/CLIProxyAPI --codex-login  --no-browser
docker compose run --rm -p 127.0.0.1:8085:8085   cliproxyapi /CLIProxyAPI/CLIProxyAPI --login        --no-browser   # Gemini
docker compose restart cliproxyapi   # pick up the new accounts
```

Open the printed URL in a browser. The provider then redirects to `http://localhost:<port>/…`. If the server is remote, forward that port first, e.g. `ssh -L 54545:127.0.0.1:54545 you@server`. Run a login several times to add more accounts; CLIProxyAPI round-robins across them.

You can also log in through CLIProxyAPI's web UI — port `8317` is published on host loopback (`127.0.0.1:8317`) by default. Open `http://127.0.0.1:8317/management.html` (via `ssh -L 8317:127.0.0.1:8317 you@server` if the server is remote) and sign in with `CLIPROXY_MANAGEMENT_KEY`.

## 4. Create the first user

1. Open `${HELM_HUB_PUBLIC_URL}/dashboard` and sign in with the admin key.
2. **Overview → Upstream Proxy** should show **CLIProxyAPI** as *reachable*, with the number of models and OAuth accounts. **Refresh** probes it again (this uses `GET /api/admin/cliproxy/status`, which never returns any key).
3. **Users & keys → Create user**: set the email, optionally `allowedProviders` and a monthly token limit, then copy the `hk_…` key. It is shown only once.

## 5. Connect Helm Desktop

In Helm Desktop open **Settings → Helm Hub**, paste the hub URL (`HELM_HUB_PUBLIC_URL`) and the user's `hk_…` key, and turn on the LLM and dictation proxy options. Desktop then sends LLM calls to `/proxy/llm/<provider>/…` and dictation to `/proxy/dictation/<provider>/…`. Usage appears per user on the dashboard.

## Operations

- **Data**: the `helm-hub-data` volume holds `hub.db`, `admin-key.txt`, `org-hook-token.txt` and the automation git repos. The `cliproxy-auth` volume holds the OAuth tokens. Back up both.
- **Upgrade**: `git pull && docker compose pull cliproxyapi && docker compose up -d --build`.
- **Logs**: `docker compose logs -f helm-hub cliproxyapi`.
- **Direct only**: to skip CLIProxyAPI, remove the `cliproxyapi` service and `depends_on`, delete the `HELM_HUB_CLIPROXY_*` variables, and set the vendor keys in `.env`.
- **Management lockout**: CLIProxyAPI bans an IP for about 30 minutes after 5 bad management keys. If the dashboard reports `management API returned HTTP 401`, fix `CLIPROXY_MANAGEMENT_KEY` before you press Refresh again.
