<img src="assets/icon.png" width="64" height="64" alt="">

# Helm

A local-first, flagship-model-first AI agent platform and team LLM proxy for individuals and small teams.

- **The Helm app & `helm d` (daemon):** runs your agents against a shared task graph, browser tabs, memory, and inbound events (Slack, GitHub, webhooks, Android) with zero cloud dependency; extra machines join as pods over Tailscale.
- **Helm in Ardia:** chats, Work (the task board), Apps, Clips and settings are tabs in the [Ardia](https://ardia.dev) browser. The Helm app has no main window: it runs the daemon, adds Helm to Ardia, and keeps dictation, Ask Helm (⌘J) and clip recording behind a menu bar item. See [docs/ardia](docs/ardia/README.md).
- **`helm` CLI & Helm Hub:** self-hosted team gateway with pooled OAuth subscription routing (`/p/claude`, `/p/codex`, `/p/antigravity`) and OpenAI-compatible API providers (`/p/<slug>`), per-user 5-hour and weekly USD budgets, live subscription quota stats, and one-command local CLI setup (`helm hub setup`).

## Choose your setup

| Setup | Platforms | What you get | Start here |
| --- | --- | --- | --- |
| **Desktop + local daemon** | macOS (Apple Silicon, 15+), Linux (`x86_64` & `arm64` AppImage / `.deb`), Windows (`x64` installer & `.zip`, Win10 2004+ / Win11) | One native Blood desktop app with bundled `helmd`, Helm in the Ardia browser + shell `helm` CLI | [Install Desktop](#install-macos-linux--windows) · [Installation guide](docs/installation.md#desktop--local-daemon) |
| **CLI / daemon-only & headless Linux** | Linux (`x86_64` & `arm64`), macOS (Apple Silicon), Windows ([`x64`](docs/installation.md#windows-x64)) | Single `helm` / `helmd` binary, zero GUI deps — use `helm hub ...` standalone or run headless `helm d` | [Headless / CLI-only](#cli-only--headless-linux) · [Installation guide](docs/installation.md#cli--daemon-only--headless-linux) |
| **Helm Hub client (coding CLIs)** | Any machine with `helm` CLI | Route `claude`, `codex`, `agy` (Antigravity), and OpenAI-compatible / OpenCode CLIs through `/p/<type>` (and `/p/<slug>` for OpenAI-compatible servers) with live model discovery & budget tracking | [Helm Hub guide](docs/helm-hub.md) |
| **Multi-machine Mesh & companions** | macOS, Linux, Windows, Android APK | Sync tasks, threads, memory, and browser automation across pods over Tailscale | [Mesh & Pods guide](docs/mesh-and-pods.md) |
| **Self-hosting Helm Hub** | Docker (Linux / cloud VM) | Team gateway with built-in OAuth providers, 5h/weekly USD limits, quota stats & web dashboard | [Hub deployment guide](deploy/hub/README.md) |

## Install (macOS, Linux & Windows)

Install or update the Helm app (written in Blood for macOS, Linux, and Windows) and the `helm` / `helmd` CLI:

- **macOS (Apple Silicon, 15+) & Linux (`x86_64` / `arm64`):**

```sh
curl -fsSL https://raw.githubusercontent.com/sudhanshug16/helm/master/scripts/install.sh | bash
```

- **Windows (`x64`, Windows 10 2004+ / Windows 11):** download and double-click `Helm_<version>_x64.exe` from the [latest GitHub Release](https://github.com/sudhanshug16/helm/releases/latest) (per-user installer, no administrator rights required; if Windows SmartScreen warns on unsigned builds, click **More info** → **Run anyway**). See [docs/installation.md#windows-x64](docs/installation.md#windows-x64).

> **The `helm` command:** The installed Helm app automatically links `~/.local/bin/helm` (and `/usr/local/bin/helm` when writable) to its bundled binary on launch, and **Settings → General → Helm app → Set up the helm command** links it when that wasn't possible. Neither the app nor `install.sh` will ever overwrite an existing non-Helm `helm` binary (such as Kubernetes Helm).

### CLI-only & headless Linux

Install just the `helm` / `helmd` binary with **zero GUI dependencies** (works on `x86_64` and `arm64` Linux servers/VMs as well as Apple Silicon macOS):

```sh
curl -fsSL https://raw.githubusercontent.com/sudhanshug16/helm/master/scripts/install.sh | bash -s -- --cli-only
```

Common flags:
- `--bin-dir /usr/local/bin` — install system-wide (default is `~/.local/bin`; add `export PATH="$HOME/.local/bin:$PATH"` if needed)
- `--version v0.1.125` — pin an exact release
- `--desktop-only`, `--deb` (Debian/Ubuntu `.deb`) — customize Desktop installs
- Private forks/mirrors: pass `GH_TOKEN` / `GITHUB_TOKEN` or sign in with `gh auth login`.

Android sideload APKs and standalone `helmd` archives (also for Windows) are published on the [latest GitHub Release](https://github.com/sudhanshug16/helm/releases/latest).

See [docs/installation.md](docs/installation.md) for the complete platform matrix, systemd setup, Kubernetes `helm` collision handling, updates, and uninstall instructions.

## Using the `helm` CLI

`helm` is the single binary for both Hub tooling and running a local pod (`helmd` remains a 100% compatible alias for existing scripts and services):

```sh
# Standalone Hub client (no local daemon required)
helm hub login 'https://hub.example.com/join#...'   # the invite link you were sent
helm hub status                       # identity, 5h/weekly USD spend, providers, local CLIs
helm hub providers --stats            # pooled provider URLs & live subscription quota
helm hub setup all                    # claude, codex, agy outside Helm (agents in Helm need no setup)

# Admin provider & OAuth setup (use --no-browser on headless SSH boxes)
helm hub provider add claude
helm hub auth claude                  # captures localhost OAuth callback (or --no-browser paste)
helm hub add-key claude               # company API key next to the subscriptions

# Self-update & local pod daemon
helm update                           # update helm / helmd from GitHub Releases (--check, --version)
helm d                                # start daemon on 127.0.0.1:4242 (+ Tailscale IPv4)
helm join <helm-mesh:...|url>         # pair this pod with another pod's mesh
```

See [docs/helm-hub.md](docs/helm-hub.md) for every provider (`/p/claude`, `/p/codex`, `/p/antigravity`, `/p/<slug>`), coding CLI config details, live zero-cache model discovery, and rolling 5h/weekly USD budgets.

## Documentation

| Guide | Covers |
| --- | --- |
| [docs/ardia/README.md](docs/ardia/README.md) | Helm in the Ardia browser: what the app does, the plugin, agents in Ardia's tabs, tests |
| [docs/one-assistant.md](docs/one-assistant.md) | Chats, Ask Helm, projects and background work |
| [docs/installation.md](docs/installation.md) | All platforms, Desktop vs CLI-only / headless Linux (`x86_64` & `arm64`), PATH & Kubernetes `helm` safety, systemd, updates & telemetry |
| [docs/helm-hub.md](docs/helm-hub.md) | Pooled providers (`/p/claude`, `/p/codex`, `/p/antigravity`), Claude / Codex / Antigravity (`agy`) / OpenAI-compatible (OpenCode) setup, headless OAuth, live model discovery & 5h/weekly USD budgets |
| [docs/mesh-and-pods.md](docs/mesh-and-pods.md) | Tailscale mesh, `helm join`, headless pods, and Android sideload APK |
| [deploy/hub/README.md](deploy/hub/README.md) | Self-hosting Helm Hub with Docker Compose, admin dashboard, and backups |
| [packages/daemon/README.md](packages/daemon/README.md) | Daemon internals, ACP harnesses, RPC / MCP / webhook endpoints, and environment variables |
| [docs/studio/first-slice.md](docs/studio/first-slice.md) | Helm Apps (Studio) builder guide |
| [apps/mobile/README.md](apps/mobile/README.md) | Helm Mobile & Android Control Bridge |

## ACP harnesses: zero API keys

Helm agents can run on any local [Agent Client Protocol](https://agentclientprotocol.com) harness you are already logged into (or routed through Helm Hub). Helm passes its tools in over `/mcp`, and agents run with the permissions of the user running `helm d`:

```sh
opencode acp                    # OpenCode            → preset "opencode"
claude-agent-acp                # Claude Code adapter → preset "claude-acp"
codex-acp                       # Codex adapter       → preset "codex-acp"
gemini --acp                    # Gemini CLI          → preset "gemini-acp"
agy acp                         # Antigravity CLI     → preset "antigravity-acp"
```

Open **Settings → Harnesses & Runs** in Helm (or call `acp.discover`) to detect installed harnesses. Direct API providers (`anthropic`, `openai`, `gemini`, `openrouter`, `openai-compatible`) remain available via `env:VAR` or `secret:name` references.

## Development quickstart

```sh
mise install          # installs the pinned Bun (see mise.toml)
bun install
bun run check         # strict typecheck across all workspaces, then full test suite
bun run dev:daemon    # start helm d (@helm/daemon) on http://127.0.0.1:4242 (+ Tailscale)
```

| Script | What it does |
| --- | --- |
| `bun run dev` | Run every workspace's `dev` script |
| `bun run dev:daemon` | Run `@helm/daemon` (`helm` / `helmd`) in watch mode |
| `bun run dev:desktop` | Run Helm's pages in Vite on http://127.0.0.1:1420, against the helmd on port 4242 (`apps/mac/scripts/build.sh` builds the Mac app; `apps/mac/scripts/build-linux.sh` builds the Linux app) |
| `bun run build` | Build every workspace that defines `build` |
| `bun run check` | Typecheck all workspaces, then run all tests (logs in `node_modules/.cache/check/`) |
| `bun run check:changed` | Typecheck all workspaces, then run only tests affected by your changes |

## Layout

```
packages/
  protocol/         @helm/protocol — canonical Zod schemas + types for every subsystem
  core/             @helm/core     — SQLite work graph, memory, mesh op-log, event engine
  daemon/           @helm/daemon   — `helm` / `helmd` CLI, agent runtime, ACP, MCP, Hub CLI
  hub/              @helm/hub      — Helm Hub team server, /p/<slug> proxy, OAuth, dashboard
  android-control/  @helm/android-control — Android companion protocol helpers
apps/
  mac/              The Helm desktop app for macOS and Linux (written in Blood + AppKit/GTK4, bundles `helmd`)
  desktop/          Helm's web interface (React, served by `helmd`) and the Ardia browser plugin
  mobile/           Expo / React Native Android sideload app
deploy/
  hub/              Docker Compose deployment for self-hosted Helm Hub
docs/               Installation, Ardia, Helm Hub, Mesh, and Studio guides
```

## Conventions

- Bun + TypeScript only, strict mode, ESM, `moduleResolution: bundler`.
- Timestamps on the wire are ISO-8601 strings; IDs are `<prefix>_<ULID>`.
- Credentials are referenced as `env:VAR` or `secret:ref` and never sent as raw values in synced state.
