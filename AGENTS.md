# Helm Engineering Rules

## 0. One User Until 1.0.0

Helm has exactly one user today: Sudhanshu, its owner. Nobody else runs it, and he is fine with things breaking. Until version 1.0.0:
- **No backwards compatibility.** No support for older Helm apps, pods, Hubs, APIs, settings, file formats or names, and no fallbacks, aliases, deprecation periods or migrations for them. Change the thing and every caller at once, and delete the old one.
- **Keep the code simple.** Delete code nothing uses. Prefer removing a feature's old path to keeping two. Don't build rollouts, feature flags or options for users who don't exist yet.
- **Still build for many users where that is the feature.** Accounts, permissions, and whose data goes where must be right from the start; keeping old versions working is what is not needed.
- **Code may break; his data may not vanish silently.** Before a change drops stored chats, tasks, notes, clips or secrets, tell him and let him choose.

Where a rule below asks for more (such as repairing existing rows on every pod), this section wins.

## 1. One Canonical Way to Run Agents (No Side-Door Runners)

Every AI/agent feature across Helm (Agents, Board tasks, Side chats, Point & Ask, Talk to Agent, App Editor / Studio, Automations, Inbox triage, or any future feature) **MUST** execute through Helm's single canonical agent runtime (`AgentRuntime` in `packages/daemon/src/agents/runtime.ts`) backed by a `Thread` and `AgentRun`.

### What this requires
- **Single execution pipeline:** Never spawn bespoke `AcpProcess` instances, one-off CLI subprocesses, or ad-hoc `llm.complete` job queues in feature modules. Route every agent turn through `AgentRuntime`, which handles:
  - Harness selection (native `codex app-server`, native `claude` CLI stream-json, ACP fallback, or direct API via `LlmClient`).
  - Unified `AgentRun` lifecycle (`queued`, `running`, `waiting_decision`, `waiting_input`, `completed`, `failed`, `cancelled`) with Stop/Cancel, retry, duration, and token/cost accounting.
  - Real-time streaming events (`message.delta`, `message.tool_call`, `run.updated`) so every chat UI automatically shows live text and live tool calls.
  - Secret requests, diagnostic logging, Sentry tracing, and chat debug links.
- **Scoped capabilities via configuration, not separate runners:** If a feature needs a restricted tool surface (e.g., no tools, read-only tools, or domain-specific tools) or structured output, configure the role / run options on `AgentRuntime` rather than building a second runner.
- **Shared chat UI:** Render conversations with the shared transcript and run-status primitives (`ThreadMessages`, `ActiveRunBar`) so live tool calls, streaming states, cancellation, and debug links work consistently everywhere.
- **Existing exceptions are migration debt, not precedent:** Legacy paths that bypass `AgentRuntime` (such as Studio's `StudioAskJobs` in `packages/daemon/src/studio/`) must be migrated onto `AgentRuntime` rather than imitated in new features.

## 2. Checking Your Work

- **While iterating:** `bun run check:changed`. It typechecks every workspace and runs only the test files that import something you changed.
- **Before you push or report done:** `bun run check`. It runs every typecheck and every test. `check:changed` never replaces this: tests that read files or spawn processes instead of importing them are not selected.
- **Don't chain `typecheck && test`, and don't run them side by side.** `check` reports both results even when the first fails, and overlapping them makes tests with time budgets fail.
- **Don't re-run a check to see more output.** The complete logs are in `node_modules/.cache/check/typecheck.log` and `node_modules/.cache/check/test.log`. Search those, and run again only after an edit.
- **Search the repo or one dependency, never `find /`.**

## 3. Done Means Released

A push to `master` runs **CI**; a green CI run starts **Release**, which builds every platform and publishes the next version. The owner uses the released app, so a change they asked to ship is finished when that version exists, not when the push succeeds.

After pushing to `master`, stay with it:
1. Follow the CI run for your commit, then the Release run it starts (`gh run list --commit <sha>`, `gh run watch <id>`). A failed Release does not turn CI red, so look at it separately. Docs- and CI-only changes release nothing.
2. If either fails, read the log (`gh run view <id> --log-failed`), fix it, push, and follow the new run, even when your change did not cause it.
3. Report the version that was published (`gh release list`), or the exact step that is still failing. Never say or imply something is released while a run is pending, failed or unchecked.

If you stop before that, say which run is still open.

## 4. Fix the Class, Not the Report

Several bugs came back three or more times (focus landing in the wrong place, stale chat titles, overlays pushing the page down) because only the reported path was fixed. For a bug report:
- Name the underlying rule that was broken, then search for every surface and caller that depends on it (desktop chat, sidebar, Board, palette, pop-outs, mobile; every write path in core). Fix or rule out each one, and say which you checked.
- When bad data was already stored, repair existing rows too, on every pod.
- Add a test that fails without the fix.

## 5. Tests and Claims

- Tests must pass on a clean CI machine: no reliance on CLIs, logins, a display or files that happen to exist on this one.
- Behaviour that only exists on macOS (Dock, focus between spaces, code signing, updates) is not verified by a Linux run. Say so instead of calling it fixed.
- Before adding a picker, setting, list or chat view, look for the existing one and reuse it.
