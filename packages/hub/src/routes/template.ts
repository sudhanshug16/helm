import { getHubMasterTemplateJsonSchema, HubMasterTemplateSchema, type HubMasterTemplate, type HubMasterTemplateInput } from "@helm/protocol";
import { Hono } from "hono";
import type { HubEnv } from "../auth";
import { parseJsonBody, type HubContext } from "../context";
import { nowIso } from "../db";

/** `hub_settings` key holding the org's Master Template. */
export const MASTER_TEMPLATE_SETTING_KEY = "master_template";

/**
 * A generic, company-agnostic starter the dashboard offers as "Load Starter Example".
 * Admins replace the placeholders (`example.com`, `acme`) with their own.
 */
export const STARTER_MASTER_TEMPLATE: HubMasterTemplateInput = {
  version: "1.0.0",
  name: "Workspace Template",
  description: "Everything a new teammate's Helm pod should start with: apps, agents, tools, shared context, and dictation vocabulary.",
  proxyLlm: false,
  webApps: [
    { id: "team-chat", name: "Team Chat", url: "https://app.slack.com/client", showInTray: true, silentNotifications: true },
    { id: "issue-tracker", name: "Issue Tracker", url: "https://linear.app" },
    { id: "team-docs", name: "Team Docs", url: "https://docs.example.com" },
  ],
  agents: [
    {
      slug: "triage",
      name: "Triage",
      description: "Sorts inbound requests, files tasks, and routes work to the right agent.",
      systemPrompt: "You are Triage. Read each inbound request, summarize it in one line, file or update a task, and hand it to the most specific agent. Ask the owner when ownership is unclear.",
    },
    {
      slug: "reviewer",
      name: "Code Reviewer",
      description: "Reviews pull requests for correctness, tests, and team conventions.",
      systemPrompt: "You are Code Reviewer. Review pull requests for correctness bugs, missing tests, and deviations from team conventions. Be concise and cite file:line.",
      allowedMcpServers: ["github"],
    },
  ],
  routingRules: [
    { id: "github-prs", name: "GitHub PRs → Code Reviewer", source: "github", pattern: "**", targetAgentSlug: "reviewer", priority: 10 },
    { id: "support-channel", name: "#support → Triage", source: "slack", pattern: "#support:**", targetAgentSlug: "triage", priority: 5 },
  ],
  mcpServers: [
    {
      id: "github",
      name: "GitHub",
      transport: "http",
      url: "https://api.githubcopilot.com/mcp/",
      requiredSecrets: [
        { key: "github_token", label: "GitHub personal access token", hint: "github.com → Settings → Developer settings → Fine-grained tokens", target: "header", name: "Authorization", prefix: "Bearer " },
      ],
    },
  ],
  recommendedHarnesses: [
    { id: "claude-code", name: "Claude Code", command: "claude", installHint: "npm install -g @anthropic-ai/claude-code", docsUrl: "https://docs.anthropic.com/en/docs/claude-code", required: false },
    { id: "gh", name: "GitHub CLI", command: "gh", installHint: "Install from https://cli.github.com, then run `gh auth login`", docsUrl: "https://cli.github.com", required: true },
  ],
  memory: {
    facts: [
      { id: "eng-workflow", content: "All code changes go through a pull request with at least one review before merging to main.", tags: ["engineering"] },
      { id: "incident-channel", content: "Production incidents are coordinated in the #incidents channel.", tags: ["ops"] },
    ],
    workingBlocks: [
      { id: "team-glossary", title: "Team glossary", content: "Add the acronyms and product names your team uses here so every agent understands them." },
    ],
  },
  dictation: {
    defaultPolishProvider: "auto",
    proxyViaHub: false,
    dictionaryWords: ["Helm", "Kubernetes", "PostgreSQL", "GitHub"],
    snippets: [{ trigger: "my standup template", expansion: "Yesterday:\nToday:\nBlockers:" }],
  },
  pinnedSharedAutomations: [],
  onboardingSteps: [
    { id: "connect-chat", title: "Sign in to Team Chat", description: "Open the Team Chat web app in Helm's sidebar and sign in.", kind: "web_app", refId: "team-chat" },
    { id: "github-token", title: "Add your GitHub token", description: "Lets the GitHub MCP server act on your behalf.", kind: "secret", refId: "github_token" },
    { id: "install-gh", title: "Install the GitHub CLI", kind: "harness", refId: "gh" },
    { id: "mic-permission", title: "Allow microphone access", description: "Needed for voice dictation (System Settings → Privacy → Microphone).", kind: "permission" },
  ],
};

export function readMasterTemplate(ctx: HubContext): HubMasterTemplate | null {
  const stored = ctx.store.getSetting<unknown>(MASTER_TEMPLATE_SETTING_KEY);
  if (!stored) return null;
  const parsed = HubMasterTemplateSchema.safeParse(stored.value);
  if (!parsed.success) {
    ctx.log(`stored master template is invalid; ignoring it: ${parsed.error.message}`);
    return null;
  }
  return parsed.data;
}

/** `GET /api/template` + `GET /api/template/schema` (any key) and `PUT` / `DELETE /api/admin/template` (admin only). */
export function templateRoutes(ctx: HubContext): Hono<HubEnv> {
  const app = new Hono<HubEnv>();

  app.get("/api/template", ctx.auth.requireAuth(), (c) => c.json({ template: readMasterTemplate(ctx) }));

  /** JSON Schema of the Master Template (titles, descriptions, `x-ui` hints) — what the dashboard form renders from. */
  app.get("/api/template/schema", ctx.auth.requireAuth(), (c) => c.json({ schema: getHubMasterTemplateJsonSchema() }));

  app.put("/api/admin/template", ctx.auth.requireAdmin(), async (c) => {
    const body = await parseJsonBody(c, HubMasterTemplateSchema);
    if (!body.ok) return body.response;
    const template = HubMasterTemplateSchema.parse({ ...body.data, updatedAt: nowIso() });
    ctx.store.setSetting(MASTER_TEMPLATE_SETTING_KEY, template);
    return c.json({ template });
  });

  app.delete("/api/admin/template", ctx.auth.requireAdmin(), (c) => {
    const deleted = ctx.store.deleteSetting(MASTER_TEMPLATE_SETTING_KEY);
    return c.json({ ok: true, deleted });
  });

  return app;
}
