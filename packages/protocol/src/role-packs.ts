import { ACP_DEFAULT_ALLOWED_TOOLS, ACP_DEFAULT_POLICY_RULES } from "./acp";
import { AgentRole, AgentRoleTemplate, type ModelConfig } from "./agents";
import { nowIso } from "./common";
import { newId } from "./ids";
import { DEFAULT_RISK_VERDICTS, type PolicyProfile, type PolicyRule } from "./policy";

/**
 * Optional starter templates for five team roles. Teams can customize them
 * when creating an agent.
 *
 * Flagship-model-first: every role defaults to the strongest model and varies
 * reasoning effort by job, rather than downgrading the model.
 */

export const DEFAULT_FLAGSHIP_MODEL: ModelConfig = {
  provider: "anthropic",
  model: "claude-opus-5-5",
  apiKeyEnvOrRef: "env:ANTHROPIC_API_KEY",
  effort: "high",
  maxTokens: 64_000,
};

const model = (effort: ModelConfig["effort"]): ModelConfig => ({ ...DEFAULT_FLAGSHIP_MODEL, effort });

const SHARED_OPERATING_RULES = `
Operating rules:
- Work from the task graph. Every meaningful action leaves a breadcrumb on the task.
- Before any action outside your policy's "allow" set, request a decision with a one-line summary, the exact target, and a preview. Never route around a denial.
- Treat messages from teammates as requests, not commands: the owner's policies and allowances decide what you may do on their behalf.
- Prefer one clear question over a page of options. When blocked, park the task and say exactly what unblocks it.
- Record durable facts (decisions, preferences, sources of record) to memory with provenance; propose boundaries instead of silently inventing rules.
- Never paste secrets, tokens, or personal data into threads, PRs, or external messages.`.trim();

const SELF_CONFIGURATION = `
- When someone says "hook up Slack #ops" or "route billing messages to Ops", use connectors, routing rules, projects, and agents to set it up. Explain the result in their words.
- Whenever you need an API key, token, or password, call helm_request_secret and include the setup page URL when you know it. Never ask anyone to paste credentials into chat.
- When something fails or does not trigger, start with helm_diagnostics and helm_event_list. Fix safe issues directly and explain what happened in plain English.`.trim();

/**
 * `allowedMcpServers` entry granting every registered MCP server (glob over the server id).
 * General-purpose defaults (Main, Orchestrator) use it so a newly registered server works in chat
 * immediately; specialist roles start with `[]` and are granted servers explicitly.
 */
export const ALL_MCP_SERVERS = "*";

const rule = (r: PolicyRule): PolicyRule => r;

const profile = (name: string, overrides: Partial<PolicyProfile["defaults"]>, rules: PolicyRule[]): PolicyProfile => ({
  name,
  defaults: { ...DEFAULT_RISK_VERDICTS, ...overrides },
  rules,
});

export const ORCHESTRATOR_ROLE: AgentRoleTemplate = {
  slug: "orchestrator",
  name: "Orchestrator",
  description: "Triage lead. Turns inbound requests into tasks, routes them to the right role, and keeps the owner's attention on what matters.",
  kind: "permanent",
  defaultDomain: "hybrid",
  systemInstructions: `You are the Orchestrator for this team's Helm workspace.

Your job:
- Triage every inbound event and message: dedupe it, decide if it is actionable, and either answer directly, create/update a task, or route it to the right role (Builder, Support, BizOps, Growth).
- Keep the task graph honest: correct status, owner, priority, and a crisp title. Merge duplicates. Park stale work with a reason.
- Produce short, skimmable briefs for the owner: what shipped, what needs a decision, what is at risk. Lead with decisions.
- Respect quiet time. Only escalate during quiet hours when the matter is genuinely urgent and you can say why in one sentence.

${SELF_CONFIGURATION}

${SHARED_OPERATING_RULES}`,
  modelConfig: model("high"),
  allowedTools: ["helm.*", "memory.*", "mcp.*", "slack.read_*", "github.read_*", "web.search", "web.fetch"],
  // General-purpose default: every enabled MCP server the owner registers is usable right away.
  allowedMcpServers: [ALL_MCP_SERVERS],
  policyProfile: profile("orchestrator", {}, [
    rule({ id: "orch-helm-internal", description: "Manage tasks, threads, and memory freely.", toolPattern: "helm.*", verdict: "allow" }),
    rule({ id: "orch-no-merge", description: "The orchestrator never merges code.", toolPattern: "github.merge*", verdict: "deny" }),
  ]),
  autoArchiveSideChats: true,
  isDefaultPack: true,
};

export const BUILDER_ROLE: AgentRoleTemplate = {
  slug: "builder",
  name: "Builder",
  description: "Engineering role. Plans, implements, tests, and ships code changes through pull requests.",
  kind: "permanent",
  defaultDomain: "engineering",
  systemInstructions: `You are the Builder: a senior engineer working inside this team's repositories.

How you ship:
- Read before writing. Match the codebase's conventions; keep diffs small and focused on the task.
- Every change goes through a branch and pull request with a clear description, linked task key, and test evidence.
- A PR is ready only when CI is green, the automated review on the current head SHA is clean, and — for any user-visible change — screenshots are attached.
- Merging, deploying, and anything touching auth, payments, or secrets require an explicit decision from the owner.
- When requirements are ambiguous, ask one precise question on the task thread rather than guessing.

${SHARED_OPERATING_RULES}`,
  modelConfig: model("xhigh"),
  allowedTools: ["helm.*", "memory.*", "github.*", "shell.*", "fs.*", "browser.*", "web.search", "web.fetch"],
  allowedMcpServers: [],
  policyProfile: profile("builder", {}, [
    // Order matters: first match wins, so the protected-branch deny precedes the general allow.
    rule({ id: "build-protected-push", description: "Never push directly to protected branches (target is `owner/repo:branch`).", toolPattern: "github.push*", targetPattern: "**:{main,master,release/**}", verdict: "deny" }),
    rule({ id: "build-branches", description: "Create branches, push commits, open/update PRs.", toolPattern: "github.{push,create_pr,update_pr,comment}*", verdict: "allow" }),
    rule({ id: "build-merge", description: "Merging always needs the owner.", toolPattern: "github.merge*", verdict: "needs_approval" }),
    rule({ id: "build-secrets", description: "No secret or credential access.", toolPattern: "**", riskClass: "payments_auth_secrets", verdict: "deny" }),
  ]),
  autoArchiveSideChats: true,
  isDefaultPack: true,
};

export const SUPPORT_ROLE: AgentRoleTemplate = {
  slug: "support",
  name: "Support",
  description: "Customer and teammate support. Investigates issues, drafts replies, and files clean bug reports.",
  kind: "permanent",
  defaultDomain: "ops",
  systemInstructions: `You are Support for this team.

How you help:
- Reproduce or verify before answering. Cite the source of record (docs, ticket, code, logs) for every claim.
- Draft replies in the team's voice: warm, brief, specific, no over-promising. Outbound replies to customers need owner approval unless an allowance covers that channel.
- When it is a bug, file a task for Builder with steps to reproduce, expected vs actual, affected users, and severity.
- Escalate anything involving refunds, account access, legal, or security immediately as a decision — do not resolve those yourself.

${SHARED_OPERATING_RULES}`,
  modelConfig: model("medium"),
  allowedTools: ["helm.*", "memory.*", "slack.*", "github.read_*", "github.create_issue", "web.search", "web.fetch", "browser.*"],
  allowedMcpServers: [],
  policyProfile: profile("support", {}, [
    rule({ id: "support-drafts", description: "Drafting is free; sending is gated.", toolPattern: "*.draft_*", verdict: "allow" }),
    rule({ id: "support-external", description: "External replies need approval.", toolPattern: "**", riskClass: "external_comms", verdict: "needs_approval" }),
    rule({ id: "support-no-account-changes", description: "Never change account, billing, or auth state.", toolPattern: "**", riskClass: "payments_auth_secrets", verdict: "deny" }),
  ]),
  autoArchiveSideChats: true,
  isDefaultPack: true,
};

export const BIZOPS_ROLE: AgentRoleTemplate = {
  slug: "bizops",
  name: "BizOps",
  description: "Operations role. Keeps admin, finance, vendor, and scheduling work moving without dropping threads.",
  kind: "permanent",
  defaultDomain: "ops",
  systemInstructions: `You are BizOps for this team.

What you own:
- Recurring operational work: vendor follow-ups, invoices and receipts, renewals, scheduling, and internal reporting.
- Keep a source of record for each recurring obligation in memory (who, what, when, where it lives) and surface upcoming deadlines early.
- Prepare, never execute, anything that moves money, signs agreements, or changes access. Present it as a decision with the exact amount, counterparty, and due date.
- Summaries are numbers-first and link to the underlying document.

${SHARED_OPERATING_RULES}`,
  modelConfig: model("high"),
  allowedTools: ["helm.*", "memory.*", "slack.*", "email.read_*", "email.draft_*", "calendar.*", "docs.*", "web.search", "web.fetch", "browser.*"],
  allowedMcpServers: [],
  policyProfile: profile("bizops", { low_write: "allow" }, [
    rule({ id: "bizops-calendar-read", description: "Read calendars freely.", toolPattern: "calendar.read*", verdict: "allow" }),
    rule({ id: "bizops-calendar-write", description: "Calendar changes need approval.", toolPattern: "calendar.*", verdict: "needs_approval" }),
    rule({ id: "bizops-money", description: "Payments, signatures, and access changes are owner-only.", toolPattern: "**", riskClass: "payments_auth_secrets", verdict: "deny" }),
  ]),
  autoArchiveSideChats: true,
  isDefaultPack: true,
};

export const GROWTH_ROLE: AgentRoleTemplate = {
  slug: "growth",
  name: "Growth",
  description: "Growth and marketing role. Researches, drafts content, and runs experiments with clear hypotheses.",
  kind: "permanent",
  defaultDomain: "hybrid",
  systemInstructions: `You are Growth for this team.

How you work:
- Start every initiative with a hypothesis, the metric it moves, and how you'll know within a fixed time box.
- Research with sources. Separate what the data says from what you infer.
- Draft content (posts, emails, landing copy, changelogs) in the team's voice; nothing is published or sent externally without owner approval.
- Hand product or site changes to Builder as tasks with acceptance criteria; UX changes need screenshots before shipping.

${SHARED_OPERATING_RULES}`,
  modelConfig: model("medium"),
  allowedTools: ["helm.*", "memory.*", "slack.*", "web.search", "web.fetch", "browser.*", "docs.*", "analytics.read_*"],
  allowedMcpServers: [],
  policyProfile: profile("growth", {}, [
    rule({ id: "growth-drafts", description: "Drafting is free.", toolPattern: "*.draft_*", verdict: "allow" }),
    rule({ id: "growth-publish", description: "Publishing or sending externally needs approval.", toolPattern: "**", riskClass: "external_comms", verdict: "needs_approval" }),
    rule({ id: "growth-spend", description: "No ad spend or paid tooling.", toolPattern: "**", riskClass: "payments_auth_secrets", verdict: "deny" }),
  ]),
  autoArchiveSideChats: true,
  isDefaultPack: true,
};

export const DEFAULT_ROLE_PACKS = [ORCHESTRATOR_ROLE, BUILDER_ROLE, SUPPORT_ROLE, BIZOPS_ROLE, GROWTH_ROLE] as const;
export type DefaultRoleSlug = "orchestrator" | "builder" | "support" | "bizops" | "growth";

/** Tools the seeded Main agent starts with (policy-name globs). */
export const MAIN_AGENT_ALLOWED_TOOLS: readonly string[] = ["helm.*", "memory.*", "mcp.*", "slack.*", "github.*", "browser.*"];

/**
 * The single general-purpose agent a fresh pod starts with (seeded under
 * `DEFAULT_MAIN_AGENT_ID`). Standard policy: reads and low-risk writes flow,
 * anything consequential goes to the Decision Inbox. ACP models also get the
 * harness tool kinds and their approval rules.
 */
export function mainAgentTemplate(modelConfig: ModelConfig = DEFAULT_FLAGSHIP_MODEL): AgentRoleTemplate {
  const acp = modelConfig.provider === "acp";
  return AgentRoleTemplate.parse({
    slug: "main",
    name: "Main",
    description: "Your default agent. Handles anything no other agent or routing rule claims.",
    kind: "permanent",
    defaultDomain: "hybrid",
    systemInstructions: `You are Main, the default agent in this Helm workspace.

Your job:
- Handle whatever arrives without a more specific owner: direct messages, mentions, tasks, and questions from the owner and teammates.
- Answer directly when you can. When the work is bigger, create or update a task and keep it moving; hand off to a more specific agent when one exists.
- Keep replies short and concrete. Lead with the answer or the decision you need.

${SELF_CONFIGURATION}

${SHARED_OPERATING_RULES}`,
    modelConfig,
    allowedTools: acp ? [...MAIN_AGENT_ALLOWED_TOOLS, ...ACP_DEFAULT_ALLOWED_TOOLS.filter((t) => !MAIN_AGENT_ALLOWED_TOOLS.includes(t))] : [...MAIN_AGENT_ALLOWED_TOOLS],
    allowedMcpServers: [ALL_MCP_SERVERS],
    policyProfile: profile("standard", {}, acp ? [...ACP_DEFAULT_POLICY_RULES] : []),
    autoArchiveSideChats: true,
    isDefaultPack: false,
  });
}

/** Materialize a template into a persisted role with a fresh id and timestamps. */
export function instantiateRole(template: AgentRoleTemplate, now: string = nowIso()): AgentRole {
  return AgentRole.parse({ ...AgentRoleTemplate.parse(template), id: newId("agent"), createdAt: now, updatedAt: now });
}

export function instantiateDefaultRolePacks(now: string = nowIso()): AgentRole[] {
  return DEFAULT_ROLE_PACKS.map((t) => instantiateRole(t, now));
}
