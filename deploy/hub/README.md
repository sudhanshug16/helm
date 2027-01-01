# Self-Hosting Helm Hub (Docker)

Helm Hub is a self-hosted team server providing:
- **Built-in native providers (`/p/<slug>`):** OAuth pools for **Claude**, **Codex**, and **Antigravity** plus **OpenAI-compatible** API providers (OpenRouter, Groq, vLLM, etc.), with multi-account 429 failover, live quota stats, and zero-cache live model discovery.
- **Per-user budgets & bird's-eye usage:** rolling 5-hour and weekly (7-day) USD spend limits (HTTP `429` + `Retry-After`), optional monthly limits, and team usage analytics (no prompt/response payload logging).
- **Helm integration:** accounts with one-time invites and a key per device, direct dictation & LLM proxy (Sarvam / Groq / OpenAI / Anthropic / Gemini / OpenRouter), Clips sharing, each user's own signed webhooks, shared automations Git smart-HTTP server, Master Template onboarding, and `/dashboard`.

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
HELM_BUILD_VERSION=$(git describe --tags) docker compose up -d --build   # the version the Hub shows; without it that is "dev"
docker compose ps                                      # helm-hub should become "healthy"
docker compose exec helm-hub cat /data/admin-key.txt   # bootstrap admin key
```

## 3. Add providers, AI accounts, people & budgets

1. Open `${HELM_HUB_PUBLIC_URL}/dashboard` and sign in with the admin key.
2. **Providers tab:** Add providers (`claude`, `codex`, `antigravity`, or `openai_compatible`) with explicit slugs (e.g. `/p/claude-team`, `/p/codex-main`, `/p/agy-main`, `/p/openrouter`).
3. **Connect AI accounts:** Click **Connect OAuth Account** on each subscription provider card, or run `helm hub auth <slug>` (add `--no-browser` on headless machines) from the CLI. Add multiple accounts per provider for automatic 429 failover. A `claude` or `codex` provider also takes company API keys (`helm hub add-key <slug>`).
4. **People tab:** Invite people, and set optional **5h USD**, **Weekly (7d) USD**, and **Monthly USD** limits. For each you get an invite link that works once within 7 days: send it to that person only. You never see or make their keys. Here you also see who has joined and who is active, sign out a device, reset the account of somebody who lost all devices, and disable or delete the account of somebody who leaves. Make an admin account for yourself too, and keep the server's admin key for setting up.
5. **Usage tab:** Monitor team token usage, 5h/weekly budget utilization bars, and live subscription quota health.
6. **Audit log tab:** What admins changed, and what happened to accounts.

What you can read as the person who runs this server, and what you should tell your team about it: [docs/helm-hub.md](../../docs/helm-hub.md#what-the-people-who-run-the-hub-can-still-read).

## 4. Connect clients

- **Helm:** Open the invite link, or paste it under **Settings → Helm Hub**. Agents then use the Hub's AI accounts by themselves, where the computer has no login of its own. For a phone, press **Your devices → Add a device** in Helm on a computer.
- **Coding CLIs outside Helm (`claude`, `codex`, `agy`, OpenCode / OpenAI SDKs):** See [docs/helm-hub.md](../../docs/helm-hub.md) (`helm hub login` + `helm hub setup`).

## Operations

- **Data volume:** `helm-hub-data` (`/data`) holds `hub.db`, `admin-key.txt`, Clips, and automation Git repos. [Upgrade](#upgrade) has the command for a backup. The file has everybody's data and the admin key in it. After putting a backup back, synced files that changed since stay on the devices: they go to the Hub again, or are kept as a `.conflict-` copy beside the backup's version. Files deleted since the backup come back. Let every device sync soon after: one that stays offline until others have changed the same file more often than it had been before takes theirs, without a copy of its own.
- **Logs:** `docker compose logs -f --tail=100 helm-hub`

## Upgrade

On the server, in `deploy/hub`. The Hub is stopped for the backup, so that nothing is missing in it:

```sh
git fetch --tags && git checkout <tag of the release>
HELM_BUILD_VERSION=$(git describe --tags) docker compose build helm-hub
docker compose stop helm-hub
docker run --rm -v helm-hub_helm-hub-data:/data -v "$HOME":/backup alpine sh -c 'umask 077 && tar czf /backup/helm-hub-data-before.tgz -C /data .'
docker compose up -d helm-hub
curl -s https://hub.example.com/healthz   # "version" is the release's now; the dashboard shows it beside its name
```

If the server has the files without git, write the version instead: `HELM_BUILD_VERSION=0.2.19`. A Hub of v0.2.18 or older says `0.1.0`, whatever it is.

The first start goes through all the steps below that the database has not had yet. The order is always: the Hub, the Cloud Pod Agent on each host, Helm on the computers, the phones. A new Helm does not connect to an older Hub, so nobody should update Helm first.

### From v0.2.18 (database version 14)

Only versions 15, 16 and 17 below are new for you. Until step 4, Helm v0.2.18 on the computers works with the new Hub and syncs as before.

1. **Cloud hosts, before the Hub:** let the agents in the pods finish, then stop the Cloud Pod Agent and the pods and copy what they have: step 1 of [A Cloud Pod of v0.2.18 or older](../cloud-pods/README.md#a-cloud-pod-of-v0218-or-older). If the old agent still runs, the new Hub has it start old pods again as soon as a phone or Helm asks for one. The new Hub also starts a Cloud Pod for everybody who has none, once a device of theirs reaches it. If you don't want that, press **Disable** at the host in the **Cloud Pods** tab now: pods that are there go on. Without cloud hosts, skip this and step 3.
2. **The Hub:** the commands above.
3. **Cloud Pod Agent:** on each host, step 3 there. Its command also sets up the firewall, which is new.
4. **Computers:** update Helm on each. Then give each a key of its own, also the first one: **Settings → Helm Hub → Your devices → Add a device** makes a link that works once within an hour. Open it in the browser of the computer it is for, and press **Open Helm** on its page; without a browser, run `helm hub login '<link>'` there. A Helm that is connected already has no field to paste it in. Open a new terminal afterwards. Why, and what is left to do by hand: version 16 below. Then open the Cloud Pod and get what was inside the old one: steps 4 to 6 there.
5. **Phones:** install the new app over the old one. It still works with the old key that was typed into it. When the Cloud Pod answers, make one more link on a computer and scan its code with the phone's camera. Its entry in the phone's list gets the new key. A phone that is connected to a computer directly, without the Hub, needs only the update.
6. **The old key, last:** when **Your devices** says that nothing has used it since, sign it out there. That starts the Cloud Pod anew and ends what runs in it, so let its agents finish first. People you made a key for do steps 4 to 6 themselves.

### What each database version changes

- **To database version 13 (webhooks of one user each):** there is no way back but the backup. On its first start the Hub drops the old webhooks with their secrets, the events still queued, and who had taken them. Users, keys, clips, providers, usage, repos and synced data stay. The addresses `/webhooks/<name>`, `/hooks/<token>` and `/hooks/org/<token>` answer 404 from then on, and `HELM_HUB_ORG_HOOK_TOKEN` is no longer read. Helm apps from before this version call the Hub not connected and get no events until they are updated.
- **To database version 14 (synced files):** update the Hub and every Helm together. Until both are new, files and chat attachments don't sync between them, in either direction, and Settings → Helm Hub on that computer says which side to update; chats and secrets do. Nothing is dropped. The first sync of each device after the update deletes nothing: a file deleted just before comes back, and one that differs is kept as a `.conflict-` copy.
- **To database version 15 (Cloud Pods):** update the Cloud Pod Agent on each host together with the Hub. Every Cloud Pod counts as stopped until its owner next uses it, and is then set up again on its files; see [deploy/cloud-pods/README.md](../cloud-pods/README.md) for what an old container had outside them.
- **To database version 16 (accounts that belong to their users):** there is no way back but the backup. No user, key or data is removed, and every key goes on working. What changes:
  - **Keys an admin made** still work, and whoever made one may still have it. Ask each person to add their device anew (Helm → **Settings → Helm Hub → Your devices → Add a device**, or **Your account** in the dashboard) and then to sign out the old key. **Reset** in the People tab does the same for them, and signs out everything.
  - **Computers that shared one key:** Helm used to copy the key between a person's computers. They show up as one device, and signing it out signs all of them out. Add each computer with its own link first. Helm no longer copies the key, so a new computer always needs a link.
  - **Whoever has a cloud container:** the key their computers share is most likely the one that was made for the container, because that one was copied too. It is in the list of devices as "Shared with the old container (cloud-pod-…)", and goes on working when the container gets a key of its own at its next use. It has the person's full rights, admin rights too, and agents in the container can read it. So add every computer with its own link, and then sign this one out.
  - **Claude Code, Codex, `agy` and `helm hub` in a terminal** have the old key if somebody ran `helm hub login` and `helm hub setup`. A computer that joins with its link, in Helm or with `helm hub login '<link>'`, gets its new key into those files too: `~/.helm/hub-cli.json`, `~/.claude/settings.json`, `~/.codex/config.toml` and Helm's blocks in the shell profile. Open a new terminal afterwards. It changes only what Helm wrote next to the address in the link, and asks the Hub about each key there: one of this person is replaced, also when it is not the one Helm had, as on a computer that got the container's key. Three cases are left to do by hand, on that computer and before the old key is signed out: the files have another address of the Hub (run `helm hub login '<another link>'` and then `helm hub setup` for each tool); the key was entered somewhere by hand, such as in OpenCode, a script or after `--no-shell`; and the key in a tool's file was signed out before the computer joined (run `helm hub setup` for that tool; `helm hub login` names the file, Helm only writes it to its log). **Sign out** warns as long as a key was used within the last week.
  - **Phones** have the key that was typed into them. Each needs a link of its own before you sign that key out.
  - **A lost computer:** add yours with links of their own, then sign out the key that the lost one has. The other computers leave the mesh too until they next connect, as the Hub does not know yet whether they have that key.
  - **Accounts that were disabled before** stay disabled with their data. Nothing deletes them by itself: press **Delete now** in the People tab, or enable the account. Only accounts disabled from now on are deleted after 30 days.
  - **Admins** no longer open other people's clips or personal automation repos, and see their automation runs without error texts. Adding a cloud host, or changing its address or token, needs the server's admin key.
  - **Members** can no longer push to the shared automations; admins can.
  - **Cloud hosts:** update the Cloud Pod Agent on each host together with the Hub (`deploy/cloud-pods`). An older one can't delete a container's files, so deleting such an account fails with a message until it is updated. From now on a container is made anew, at once, whenever its user signs out a device, because it gets a new key. `/data` and `/workspace` stay, and with them the logins and sessions of the agents; anything else in the container is lost. A container from before version 15 is kept beside the new one, stopped, until you remove it or delete the account; see [deploy/cloud-pods/README.md](../cloud-pods/README.md).
  - **Files of deleted containers:** deleting a container keeps its files on the host. The Hub now remembers which hosts have files of whom, and deletes them with the account. For containers deleted before this version it goes by their region. It can't know of files on a host you had already removed from the Hub: delete those there by hand (`<pods root>/<user id>` and `<workspaces root>/<user id>`).
  - **Removing a cloud host** is refused while it has files of somebody. If the host is gone for good, confirm the removal in the dashboard (`?forget=1` in scripts): its files are then out of the Hub's reach, and accounts that wait for it can be deleted. A container that the Hub was told to forget is stopped once its host answers again, as long as the Hub still knows the host.
  - **Clips** must be webm, mp4 or quicktime videos. Older ones keep playing.
  - **Scripts:** `POST /api/admin/users/:id/keys`, `PATCH /api/admin/keys/:id` and `disabled` in `PATCH /api/admin/users/:id` are gone. Creating a user answers with `invite.url` instead of a key, and `/join` is the page of every link. New: `POST /api/admin/users/:id/{reset,disable,enable}`, `DELETE /api/admin/users/:id`, `GET /api/admin/audit`, `GET /api/admin/people`.
- **To database version 17 (company API keys):** nothing is dropped. Every account in a provider is a subscription, and everybody may use both kinds, until you say otherwise. Agents in Helm now use the Hub's accounts by themselves where a computer has no AI login of its own; the old switch "Proxy LLM requests through Hub" is gone, and each computer has the choice under **Settings → Helm Hub → AI accounts**.
