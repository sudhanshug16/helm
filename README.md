<img src="assets/icon.svg" width="64" height="64" alt="">

# Helm

A local-first, flagship-model-first AI agent daemon for individuals and small teams.
`helmd` runs your agent roles (Orchestrator, Builder, Support, BizOps, Growth) against a shared
task graph, routes events from Slack/GitHub/webhooks/your phone, and gates consequential actions
behind an owner-approval policy engine. It works on a single machine with no cloud dependency;
extra devices join as pods over Tailscale.

## Quickstart

```sh
mise install          # installs the pinned Bun (see mise.toml)
bun install
bun test              # run all tests
bun run typecheck     # strict TS across every workspace
```

| Script               | What it does                                      |
| -------------------- | ------------------------------------------------- |
| `bun run dev`        | Run every workspace's `dev` script                |
| `bun run dev:daemon` | Run `helmd` (`@helm/daemon`) in watch mode        |
| `bun run dev:desktop`| Run the desktop app (`@helm/desktop`)             |
| `bun run build`      | Build every workspace that defines `build`        |
| `bun run test`       | `bun test` across the repo                        |
| `bun run typecheck`  | `tsc --noEmit` in every workspace                 |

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
| `agents`      | Agent roles, model config, threads, messages, runs                                       |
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
- Credentials are referenced as `env:VAR` or `secret:ref` and never sent as raw values.
