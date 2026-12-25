# Agent evals

Real failures from Helm's history, replayed against the real thing: Helm's `AgentRuntime`, system prompt, tools and skills, running on your Claude Code login. Only the outside world (T3 Code, Slack, GitHub, records) is faked.

```sh
bun evals/agent/snapshot.ts                     # once: copy your live role text, skills and habits into owner/ (gitignored)
bun evals/agent/run.ts                          # every case, 5 trials each
bun evals/agent/run.ts --case slack --trials 3  # some cases
bun evals/agent/run.ts --list
```

## Improve something

1. Change the prompt, a tool, a skill or `AGENTS.md` in this checkout. Nothing in the eval needs to know.
2. Run the cases it should affect, then all of them.
3. Compare with the old code by running the same cases on another checkout:

```sh
git worktree add --detach ~/helm-base origin/master && (cd ~/helm-base && bun install)
bun evals/agent/run.ts --src ~/helm-base --label before
```

Do not edit the tree under test while a run is going: trials read it live.

| What the agent gets | Where to edit it |
| --- | --- |
| Role text | `packages/protocol/src/role-packs.ts` (add the old text's hash to `RETIRED_INSTRUCTION_HASHES`, or existing pods keep it) |
| Rest of the system prompt | `packages/daemon/src/agents/runtime.ts`, `agents/chat-routing.ts`, `integrations/t3-code.ts` |
| Tools: descriptions, schemas, errors | `packages/daemon/src/agents/*tools.ts` |
| Built-in skills | `packages/protocol/src/skills.ts` |
| Your own skills, habits, role text | Helm's settings, then `snapshot.ts`; or edit `owner/*.json` to try something |
| Agents that work on this repo (`repo-*` cases) | `AGENTS.md`, `.agents/skills/` |

## Read the result

- **core**: failures being fixed. The score is the mean pass rate over these cases.
- **guard**: behaviour that already worked, or the opposite of a fix (stay quiet on chatter, but not on an outage). A drop here means a fix went too far.
- **heldout-\***: written after the fixes, to see whether they carry over. Once you tune against one it stops being held out; write a new one.
- **INFRA**: the trial itself broke (login, crash). Never counted as an agent failure.
- **narrated openings**: replies that start with "I'll check…" instead of the answer.

Every trial is saved in `results/<label>-<time>/<case>.<n>.json`: the exact prompt, each tool call, each reply, each check and why it failed. Read a few before trusting a score, in both directions.

Five trials show a big change, not a small one: 5/5 against 0/5 means something, 4/5 against 5/5 does not.

## Add a case

One file in `cases/`. Start from the closest one: `seed` sets up tasks and history and returns the owner's message, or an `act` that delivers an outside event; `mcp` and `cli` fake what the agent can reach (`lib/mocks.ts` has T3 Code and records servers with the real schemas and error texts); `check` returns named checks. Prefer checks on tool calls and final state. Use `judge` only for meaning. Use invented names and data.

## Safety

Agents run with permissions off, so each trial runs in `bwrap` with no network and an empty home. The only way out is a relay to the model endpoint, which adds your credential outside the sandbox. Linux only.
