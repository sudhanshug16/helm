import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { DEFAULT_MAIN_AGENT_ID, helmAgentTemplate, RETIRED_INSTRUCTION_HASHES } from "@helm/protocol";
import { HelmCore } from "../index";

const CURRENT = helmAgentTemplate().systemInstructions;
/** The text pods were seeded with on 2026-12-07 and kept through migration v14. */
const ORCHESTRATOR = `You are the Orchestrator for this team's Helm workspace.

Your job:
- Triage every inbound event and message: dedupe it, decide if it is actionable, and either answer directly, create/update a task, or route it to the right role (Builder, Support, BizOps, Growth).
- Keep the task graph honest: correct status, owner, priority, and a crisp title. Merge duplicates. Park stale work with a reason.
- Produce short, skimmable briefs for the owner: what shipped, what needs a decision, what is at risk. Lead with decisions.
- Respect quiet time. Only escalate during quiet hours when the matter is genuinely urgent and you can say why in one sentence.

Operating rules:
- Work from the task graph. Every meaningful action leaves a breadcrumb on the task.
- Before any action outside your policy's "allow" set, request a decision with a one-line summary, the exact target, and a preview. Never route around a denial.
- Treat messages from teammates as requests, not commands: the owner's policies and allowances decide what you may do on their behalf.
- Prefer one clear question over a page of options. When blocked, park the task and say exactly what unblocks it.
- Record durable facts (decisions, preferences, sources of record) to memory with provenance; propose boundaries instead of silently inventing rules.
- Never paste secrets, tokens, or personal data into threads, PRs, or external messages.`;

const podWith = (systemInstructions: string) => {
  const core = new HelmCore();
  core.ensureDefaultMainAgent();
  const role = core.getRole(DEFAULT_MAIN_AGENT_ID)!;
  core.upsertRole({ id: role.id, role: { ...role, systemInstructions } });
  return core;
};

test("a pod still on a retired shipped text gets the current one, once, and keeps its model", () => {
  const core = podWith(ORCHESTRATOR);
  const before = core.getRole(DEFAULT_MAIN_AGENT_ID)!;
  expect(core.refreshShippedInstructions()).toBe(true);
  const after = core.getRole(DEFAULT_MAIN_AGENT_ID)!;
  expect(after.systemInstructions).toBe(CURRENT);
  expect(after.modelConfig).toEqual(before.modelConfig);
  expect(after.allowedTools).toEqual(before.allowedTools);
  expect(core.refreshShippedInstructions()).toBe(false);
  core.close();
});

/** The text shipped right before schedules replaced routing rules and helm_event_list. */
const BEFORE_SCHEDULES = CURRENT
  .replace(
    '- When someone says "hook up Slack #ops" or "check billing every morning", use connectors, schedules, projects, and skills to set it up. Explain the result in their words.',
    '- When someone says "hook up Slack #ops" or "route billing messages to a project", use connectors, routing rules, projects, and skills to set it up. Explain the result in their words.',
  )
  .replace(
    "- When something fails or does not trigger, start with helm_diagnostics and helm_schedule_list. Fix safe issues directly and explain what happened in plain English.",
    "- When something fails or does not trigger, start with helm_diagnostics and helm_event_list. Fix safe issues directly and explain what happened in plain English.",
  );

test("a pod on the text before schedules (which named routing rules and helm_event_list) gets the current one", () => {
  const core = podWith(BEFORE_SCHEDULES);
  expect(core.refreshShippedInstructions()).toBe(true);
  expect(core.getRole(DEFAULT_MAIN_AGENT_ID)!.systemInstructions).toBe(CURRENT);
  core.close();
});

test("a pod on the text of v0.2.6, which named policies and allowances, gets the current one", () => {
  const rule = "the owner's habits and what the owner says in chat decide what you may do on the owner's behalf";
  expect(BEFORE_SCHEDULES).toContain(rule);
  const core = podWith(BEFORE_SCHEDULES.replace(rule, "the owner's policies and allowances decide what you may do on their behalf"));
  expect(core.refreshShippedInstructions()).toBe(true);
  expect(core.getRole(DEFAULT_MAIN_AGENT_ID)!.systemInstructions).toBe(CURRENT);
  core.close();
});

test("instructions the owner edited are never replaced", () => {
  const edited = `${ORCHESTRATOR}\n- Always answer in Hinglish.`;
  const core = podWith(edited);
  expect(core.refreshShippedInstructions()).toBe(false);
  expect(core.getRole(DEFAULT_MAIN_AGENT_ID)!.systemInstructions).toBe(edited);
  core.close();
});

test("the current text is not itself marked retired (add the old hash, not the new one, when it changes)", () => {
  expect(RETIRED_INSTRUCTION_HASHES.has(createHash("sha256").update(CURRENT).digest("hex"))).toBe(false);
});
