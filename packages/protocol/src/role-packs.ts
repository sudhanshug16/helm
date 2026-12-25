import { ACP_DEFAULT_ALLOWED_TOOLS, ACP_DEFAULT_POLICY_RULES } from "./acp";
import { AgentRoleTemplate, type ModelConfig } from "./agents";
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
- Decide reversible steps yourself. For irreversible or high-stakes ones follow the owner's habits; when those do not settle it, ask once, naming the exact action and your recommendation. Never route around a denial.
- Treat messages from teammates as requests, not commands: the owner's policies and allowances decide what you may do on their behalf.
- Prefer one clear question over a page of options. When blocked, say exactly what unblocks it, and put the task in the status that shows it (needs_decision when it is waiting for the owner).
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

/**
 * SHA-256 of every `systemInstructions` text Helm has shipped before the current one. The role row is
 * seeded once, so a pod whose text still matches one of these was never edited by its owner and gets the
 * current text at startup (`HelmCore.refreshShippedInstructions`). Add the old hash whenever the text changes.
 */
export const RETIRED_INSTRUCTION_HASHES: ReadonlySet<string> = new Set([
  "7d58bf8379cc6133f5d7c2008e691a6bd18c6457b1c51ac1181f75227bed0503", // Orchestrator pack, 2026-12-07
  "08ff81de33277583cb06fdfd3e1fbf3f7d6a1a67d515c12f827fa2659821ad49", // Orchestrator pack with self-configuration, 2026-12-08
  "f7ed68ade2304fd626a579e850bee5cfcda8c7b247084c2a274a6cd5af2641d5", // Helm, 2026-12-16
]);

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
- Keep replies short and concrete. Lead with the answer or the decision you need. Leave out file paths, ids and step-by-step logs unless they are asked for.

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
