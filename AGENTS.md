# Helm Engineering Rules

## 1. One Canonical Way to Run Agents (No Side-Door Runners)

Every AI/agent feature across Helm (Agents, Board tasks, Side chats, Point & Ask, Talk to Agent, App Editor / Studio, Automations, Inbox triage, or any future feature) **MUST** execute through Helm's single canonical agent runtime (`AgentRuntime` in `packages/daemon/src/agents/runtime.ts`) backed by a `Thread` and `AgentRun`.

### What this requires
- **Single execution pipeline:** Never spawn bespoke `AcpProcess` instances, one-off CLI subprocesses, or ad-hoc `llm.complete` job queues in feature modules. Route every agent turn through `AgentRuntime`, which handles:
  - Harness selection (native `codex app-server`, native `claude` CLI stream-json, ACP fallback, or direct API via `LlmClient`).
  - Unified `AgentRun` lifecycle (`queued`, `running`, `waiting_decision`, `waiting_input`, `completed`, `failed`, `cancelled`) with Stop/Cancel, retry, duration, and token/cost accounting.
  - Real-time streaming events (`message.delta`, `message.tool_call`, `run.updated`) so every chat UI automatically shows live text and live tool calls.
  - Policy gates, approvals, secret requests, diagnostic logging, Sentry tracing, and chat debug links.
- **Scoped capabilities via configuration, not separate runners:** If a feature needs a restricted tool surface (e.g., no tools, read-only tools, or domain-specific tools) or structured output, configure the role / run options on `AgentRuntime` rather than building a second runner.
- **Shared chat UI:** Render conversations with the shared transcript and run-status primitives (`ThreadMessages`, `ActiveRunBar`) so live tool calls, streaming states, cancellation, and debug links work consistently everywhere.
- **Existing exceptions are migration debt, not precedent:** Legacy paths that bypass `AgentRuntime` (such as Studio's `completeViaBareAcp` / `StudioAskJobs` in `packages/daemon/src/studio/`) must be migrated onto `AgentRuntime` rather than imitated in new features.

## 2. Checking Your Work

- **While iterating:** `bun run check:changed`. It typechecks every workspace and runs only the test files that import something you changed.
- **Before you push or report done:** `bun run check`. It runs every typecheck and every test. `check:changed` never replaces this: tests that read files or spawn processes instead of importing them are not selected.
- **Don't chain `typecheck && test`, and don't run them side by side.** `check` reports both results even when the first fails, and overlapping them makes tests with time budgets fail.
- **Don't re-run a check to see more output.** The complete logs are in `node_modules/.cache/check/typecheck.log` and `node_modules/.cache/check/test.log`. Search those, and run again only after an edit.
- **Search the repo or one dependency, never `find /`.**
