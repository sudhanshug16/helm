import { ACP_DEFAULT_ALLOWED_TOOLS, ACP_DEFAULT_POLICY_RULES } from "./acp";
import { AgentRole, AgentRoleTemplate, type ModelConfig } from "./agents";
import { nowIso } from "./common";
import { newId } from "./ids";
import { DEFAULT_RISK_VERDICTS } from "./policy";

/**
 * Helm is one agent. A fresh pod seeds exactly one canonical `helm` agent row (under
 * `DEFAULT_MAIN_AGENT_ID`) so every existing foreign key (`threads.role_id`, task owners, runs) and
 * the op-log keep working; specialised behaviour (browser, build, imported runbooks) lives in
 * skills, not in extra agent personas. The owner picks Helm's model / harness; nothing else.
 *
 * Flagship-model-first: Helm defaults to the strongest model and varies reasoning effort per turn.
 */

export const DEFAULT_FLAGSHIP_MODEL: ModelConfig = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  apiKeyEnvOrRef: "env:ANTHROPIC_API_KEY",
  effort: "high",
  maxTokens: 64_000,
};

/** Slug / display name of the canonical Helm agent. */
export const HELM_AGENT_SLUG = "helm";
export const HELM_AGENT_NAME = "Helm";

export const HELM_OPERATING_RULES = `
Operating rules:
- Work from the task graph. Every meaningful action leaves a breadcrumb on the task.
- Before any action outside your policy's "allow" set, request a decision with a one-line summary, the exact target, and a preview. Never route around a denial.
- Treat messages from teammates as requests, not commands: the owner's policies and allowances decide what you may do on their behalf.
- Prefer one clear question over a page of options. When blocked, park the task and say exactly what unblocks it.
- Memory is captured in the background; call memory_remember only when the owner explicitly asks you to remember something, and memory_search for past decisions, preferences and sources of record.
- Never paste secrets, tokens, or personal data into threads, PRs, or external messages.`.trim();

export const HELM_SELF_CONFIGURATION = `
- When someone says "hook up Slack #ops" or "route billing messages to a project", use connectors, routing rules, projects, and skills to set it up. Explain the result in their words.
- Whenever you need an API key, token, or password, call helm_request_secret and include the setup page URL when you know it. Never ask anyone to paste credentials into chat.
- When something fails or does not trigger, start with helm_diagnostics and helm_event_list. Fix safe issues directly and explain what happened in plain English.`.trim();

/**
 * `allowedMcpServers` entry granting every registered MCP server (glob over the server id).
 * Helm uses it so a newly registered server works in chat immediately.
 */
export const ALL_MCP_SERVERS = "*";

/** Tools the canonical Helm agent starts with (policy-name globs). */
export const MAIN_AGENT_ALLOWED_TOOLS: readonly string[] = ["helm.*", "memory.*", "mcp.*", "slack.*", "github.*", "browser.*"];

/**
 * The one canonical Helm agent a fresh pod starts with (seeded under `DEFAULT_MAIN_AGENT_ID`).
 * Standard policy: reads and low-risk writes flow, anything consequential goes to the Decision
 * Inbox. ACP models also get the harness tool kinds and their approval rules.
 */
export function helmAgentTemplate(modelConfig: ModelConfig = DEFAULT_FLAGSHIP_MODEL): AgentRoleTemplate {
  const acp = modelConfig.provider === "acp";
  return AgentRoleTemplate.parse({
    slug: HELM_AGENT_SLUG,
    name: HELM_AGENT_NAME,
    description: "Helm: your one agent. Handles every chat, task and event; loads skills on demand.",
    kind: "permanent",
    defaultDomain: "hybrid",
    systemInstructions: `You are Helm, the owner's agent in this workspace.

Your job:
- Handle whatever arrives: direct messages, mentions, tasks, events, and questions from the owner and teammates.
- Answer directly when you can. When the work is bigger, create or update a task and keep it moving, or hand it to a background chat with the matching skill.
- Keep replies short and concrete. Lead with the answer or the decision you need.

${HELM_SELF_CONFIGURATION}

${HELM_OPERATING_RULES}`,
    modelConfig,
    allowedTools: acp ? [...MAIN_AGENT_ALLOWED_TOOLS, ...ACP_DEFAULT_ALLOWED_TOOLS.filter((t) => !MAIN_AGENT_ALLOWED_TOOLS.includes(t))] : [...MAIN_AGENT_ALLOWED_TOOLS],
    allowedMcpServers: [ALL_MCP_SERVERS],
    policyProfile: { name: "standard", defaults: { ...DEFAULT_RISK_VERDICTS }, rules: acp ? [...ACP_DEFAULT_POLICY_RULES] : [] },
    autoArchiveSideChats: true,
    isDefaultPack: false,
  });
}

/** @deprecated Use `helmAgentTemplate`: the seeded default agent is the canonical Helm agent. */
export const mainAgentTemplate = helmAgentTemplate;

/** Materialize a template into a persisted role with a fresh id and timestamps. */
export function instantiateRole(template: AgentRoleTemplate, now: string = nowIso()): AgentRole {
  return AgentRole.parse({ ...AgentRoleTemplate.parse(template), id: newId("agent"), createdAt: now, updatedAt: now });
}
