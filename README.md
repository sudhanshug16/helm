<img src="assets/icon.png" width="64" height="64" alt="">

# Helm

A local-first, flagship-model-first AI agent daemon for individuals and small teams.
`helmd` runs your agent roles (Orchestrator, Builder, Support, BizOps, Growth) against a shared
task graph, routes events from Slack/GitHub/webhooks/your phone, and gates consequential actions
behind an owner-approval policy engine. It works on a single machine with no cloud dependency;
extra devices join as pods over Tailscale.

## Install (macOS & Linux)

Install or update `helmd` and Helm Desktop on Apple Silicon macOS or x86_64 Linux.
Use this command for a public repo.

```sh
curl -fsSL https://raw.githubusercontent.com/sudhanshug16/helm/master/scripts/install.sh | bash
```

While `sudhanshug16/helm` is private, sign in with `gh auth login` using an account with
repo access, then fetch the installer through the authenticated GitHub API.

```sh
gh api --hostname github.com -H 'Accept: application/vnd.github.raw+json' 'repos/sudhanshug16/helm/contents/scripts/install.sh?ref=master' | bash
```

The installer also accepts `GH_TOKEN` or `GITHUB_TOKEN` with read access to the repository's
contents. With a local copy of the script, run `bash scripts/install.sh`. For either pipeline,
use `| bash -s -- --version v0.1.0 --daemon-only` to pin a release and install just `helmd`.

### Updates

In Helm Desktop, open **System → Updates** to check GitHub Releases and see the
daemon, installed Desktop, and connected client versions across the mesh. You can
update the current client, an individual pod, or the entire connected network.
**Auto-update** is a synced setting and applies newer stable releases.

By default, helmd checks `sudhanshug16/helm` at startup and every 30 minutes.
`HELM_UPDATE_REPO` sets the default GitHub repository, and `HELM_UPDATE_CHECK_MS=0`
disables scheduled checks. A repository set through `system.update_config` takes
precedence and syncs across pods. helmd supports `HELM_GITHUB_TOKEN` or
`GITHUB_TOKEN` for authenticated GitHub requests. Desktop clients download
their own release assets directly from GitHub. For private releases, they can
use GitHub CLI credentials on the client machine.

Installations verify release assets against `SHA256SUMS.txt` before replacing
files. Desktop self-update supports the app in `/Applications/Helm.app`, Linux
AppImage installations, and Windows installers. Linux `.deb` installations
use their package manager for updates.

Run with `--help` for all options, including `--desktop-only`, `--deb` for Debian-based Linux,
and `--with-chrome-ext` to install the unpacked Chrome extension.

The installer verifies SHA-256 checksums before installing. It puts `helmd` in `~/.local/bin`
and the desktop app in `/Applications/Helm.app` on macOS or `~/.local/bin/Helm.AppImage` on
Linux. Use `--app-dir "$HOME/Applications"` for a user-local macOS install. The macOS installer
clears quarantine attributes on the copied app and daemon. Start `helmd` and launch the desktop
app with `open -a Helm` on macOS or `~/.local/bin/Helm.AppImage` on Linux.

Download the Windows installer, Android APK, and Chrome extension ZIP from the
[latest Helm release](https://github.com/sudhanshug16/helm/releases/latest).

### Crash & error reporting

Release builds report crashes and errors to Sentry when the `SENTRY_DSN` repository secret is
set. This covers native Crashpad minidumps, main-process and renderer errors, `helmd`, and Hub.
Before an event leaves the machine, Helm strips tokens, transcripts, prompts, clipboard
contents, request bodies, URL query strings, IP addresses, and home-directory usernames. Session
Replay is never enabled. Each process sends at most 3 events per distinct error and 30 events per
session, which protects the Free Tier quota. Users can turn reporting off in **Settings → General →
Privacy**. The change takes effect immediately and also sets `HELM_TELEMETRY=0` for the bundled
`helmd`.

Standalone `helmd` and `helm-hub` report only when `HELM_SENTRY_DSN` or `SENTRY_DSN` is set.
`HELM_TELEMETRY=0` or `DO_NOT_TRACK=1` turns reporting off. To upload source maps, set the
`SENTRY_AUTH_TOKEN`, `SENTRY_ORG`, and `SENTRY_PROJECT` secrets. Without all three, the release
workflow skips the upload. Source maps are removed before the installers are packaged.

## Quickstart

```sh
mise install          # installs the pinned Bun (see mise.toml)
bun install
bun test              # run all tests
bun run typecheck     # strict TS across every workspace
bun run dev:daemon    # start helmd on http://127.0.0.1:4242 (+ your Tailscale IP)
```

### More machines: just run `helmd`

With Tailscale up, plain `helmd` listens on `127.0.0.1:4242` and on the machine's Tailscale
IPv4 (`100.x.y.z:4242`), so other pods and your phone reach it across your tailnet with no
`HELM_HOST`. It never binds LAN or public interfaces. Copy a join code from **System → Pods**
in the desktop app (or `mesh.join_info`) and run `helmd join <code>` on the other machine.
Set `HELM_HOST=127.0.0.1` to stay loopback-only, or `HELM_TAILSCALE=0` to skip Tailscale.

### ACP first: zero API keys

Agent roles can run on any local [Agent Client Protocol](https://agentclientprotocol.com) harness
you are already logged into. No raw API keys are needed: the harness uses its own login,
and Helm passes its tools in through its `/mcp` server and gates every permission request through
the owner's policy engine and Decision Inbox.

```sh
opencode acp                    # OpenCode            → preset "opencode"
claude-agent-acp                # Claude Code adapter → preset "claude-acp"  (or npx @zed-industries/claude-agent-acp)
codex-acp                       # Codex adapter       → preset "codex-acp"   (or npx @zed-industries/codex-acp)
gemini --acp                    # Gemini CLI          → preset "gemini-acp"
agy acp                         # Antigravity CLI     → preset "antigravity-acp"
```

Install one, open **System → Detected ACP harnesses** in the desktop app (or call `acp.discover`), then
create an agent with the *ACP (Local Agent Harness)* provider. Direct API providers
(`anthropic`, `openai`, `gemini`, `openrouter`, `openai-compatible`) remain available through
`env:VAR` / `secret:name` credential references. Details: [`packages/daemon/README.md`](packages/daemon/README.md#acp-first-quickstart-no-api-keys).

| Script               | What it does                                      |
| -------------------- | ------------------------------------------------- |
| `bun run dev`        | Run every workspace's `dev` script                |
| `bun run dev:daemon` | Run `helmd` (`@helm/daemon`) in watch mode        |
| `bun run dev:desktop`| Run the desktop app (`@helm/desktop`)             |
| `bun run build`      | Build every workspace that defines `build`        |
| `bun run test`       | `bun test` across the repo                        |
| `bun run typecheck`  | `tsc --noEmit` in every workspace                 |
| `bun run check`      | Typecheck, then all tests; full logs in `node_modules/.cache/check` |
| `bun run check:changed` | The same, with only the tests your changes affect |

### Apps (Studio pilot)

Open **Apps** in Helm Desktop to start a blank App or try **Orientations** on sample records.
Use **Insert** for tables, switches, charts, maps and reusable custom layouts. In **Edit**, click
one or more components to attach them to the page’s **Chat** below the canvas. Remove all
attachments to edit the whole page. Requests keep running when you leave, and checked edits save to the draft
automatically. Use **Undo** or **History** to restore a revision.

Each query can use a different MCP server on the same page. Studio matches requests to
enabled servers the App Builder can access. **Publish**
checks the draft and makes it live on this pod. Choose **Open Live** to load real records with
your own sign-in. See the [Studio guide](docs/studio/first-slice.md) for prompts and data handling.

### Dictation

Drag the listening or transcription pill to move it. Helm remembers the position on desktops that allow window placement.

## Layout

```
packages/
  protocol/   @helm/protocol — canonical Zod schemas + types for every subsystem
apps/         daemon, desktop, mobile, chrome-extension, android-control (coming next)
```

### `@helm/protocol`

The single source of truth all apps compile against. Every export is a Zod schema with a
same-named TypeScript type, or a small pure helper.

| Module        | Covers                                                                                   |
| ------------- | ---------------------------------------------------------------------------------------- |
| `ids`         | Prefixed monotonic ULIDs (`task_…`, `thr_…`, `dec_…`, …) and task keys (`T-1`)           |
| `work-graph`  | Tasks, statuses & transitions, PR info / ship-readiness, breadcrumbs                     |
| `agents`      | Agent roles, model config (direct API or `acp`), threads, messages, runs                 |
| `acp`         | ACP harness presets, discovery info, default ACP tool globs and policy rules             |
| `role-packs`  | The five default team roles, ready to instantiate                                        |
| `memory`      | Bi-temporal facts, working-memory blocks, boundary proposals                             |
| `policy`      | Risk classes, verdicts, policy evaluation, decisions, allowances, quiet time             |
| `events`      | Inbound events, routing rules, connectors                                                |
| `mesh`        | Pods, HLC + hash-chained op log, Chrome-extension and Android control protocols          |
| `rpc`         | The "UI = Agent" method map, request/response envelopes, and the live stream event union |

```ts
import { newId, Task, parseRpcParams, type HelmStreamEvent } from "@helm/protocol";
```

## Conventions

- Bun + TypeScript only, strict mode, ESM, `moduleResolution: bundler`.
- Timestamps on the wire are ISO-8601 strings; IDs are `<prefix>_<ULID>`.
- Credentials are referenced as `env:VAR` or `secret:ref` and never sent as raw values; ACP roles need none.
