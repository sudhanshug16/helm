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
