import { HelmError, type HelmCore } from "@helm/core";
import {
  IssueReportInputSchema,
  MacroIdSchema,
  MacroKindSchema,
  MacroRunStatusSchema,
  MacroScopeSchema,
  MacroSourceSchema,
  type MacroSource,
  type MacroSummary,
} from "@helm/protocol";
import { z } from "zod";
import type { HubClient } from "../hub/client";
import type { MacroRunner, MacroServerGuard } from "../macros/runner";
import type { MacroStore } from "../macros/store";
import type { McpClientManager } from "../tools/mcp-client";
import { promptToolNames } from "./mcp-compact";
import { mcpAccessDeniedMessage, mcpServerInventory, roleAllowsMcpServer, roleHasMcpTools, type McpOAuthStatusFn, type McpServerAccessInfo } from "./mcp-access";
import type { ToolContext, ToolRegistry } from "./tool-registry";

export interface MacroToolDeps {
  core: Pick<HelmCore, "macroRuns" | "getRole">;
  store: MacroStore;
  runner: MacroRunner;
  hub: HubClient;
  mcpClients: Pick<McpClientManager, "list">;
  /** OAuth sign-in state per MCP server (for `helm_hub_info`). */
  mcpOAuthStatus?: McpOAuthStatusFn;
}

/** `MacroSummary` (manifest + recent run health) for one macro. */
export function macroSummary(core: Pick<HelmCore, "macroRuns">, source: MacroSource): MacroSummary {
  const health = core.macroRuns.health(source.manifest.id);
  return {
    manifest: source.manifest,
    lastRunAt: health.lastRunAt,
    lastRunStatus: health.lastRunStatus,
    recentNPlusOneCount: health.recentNPlusOneCount,
    recentErrorCount: health.recentErrorCount,
  };
}

/** An agent may only reach MCP servers in its `allowedMcpServers`; the owner may reach any. */
export function serverGuardFor(core: Pick<HelmCore, "getRole">, ctx: ToolContext): MacroServerGuard | undefined {
  if (!ctx.roleId) return undefined;
  const role = core.getRole(ctx.roleId);
  const guard: MacroServerGuard = (serverId) => !!role && roleAllowsMcpServer(role, serverId);
  guard.deniedMessage = (ids) => mcpAccessDeniedMessage(role?.slug ?? String(ctx.roleId), ids);
  return guard;
}

export interface MacroPromptOptions {
  /** Helm Hub universal webhook URL template, when the hub is connected. */
  webhookUrlTemplate?: string;
  /** Enabled MCP servers with auth status and this agent's access (see `mcpServerInventory`). */
  mcpServers?: McpServerAccessInfo[];
  /** Whether this agent may call `mcp_list_tools` / `mcp_call` directly. */
  canCallMcpTools?: boolean;
}

function accessLabel(s: McpServerAccessInfo): string {
  return s.access === "not_allowed" ? "not in allowedMcpServers — ask owner to enable in Edit Agent → MCP servers" : "allowed";
}

/** System-prompt section: UI macros for dashboards, MCP server inventory, deterministic macros, anti-N+1 rules, hub webhook URL. */
export function macroPromptSection(opts: MacroPromptOptions = {}): string {
  const { webhookUrlTemplate, mcpServers = [], canCallMcpTools = true } = opts;
  const lines = [
    "## Macros & Anti-N+1 Guidelines",
    "- Dashboards, admin screens, tables, list views, reports, internal tools: build a Helm UI Macro (manifest kind \"ui\"; uiMode \"structured\" returning header/metrics/filters/table/detail/form/chart blocks from render(ctx), or uiMode \"sandbox\"). Save it with helm_macro_save (it appears in Helm's Macros sidebar tab), then verify it live with helm_macro_render: real rows, no error, and zero N+1 warnings in telemetry before handing it to the owner. Do not propose standalone backend endpoints or static snapshots when a registered MCP server already exposes the data.",
    canCallMcpTools
      ? "- Before writing macro code, know the tools: use the server's tools line below when present, else call mcp_list_tools (compact; pass tool for one full schema). Call schema_describe via mcp_call when the server has generic read tools like records_query / records_aggregate."
      : "- You cannot call mcp_list_tools / mcp_call directly (your allowed tools do not include mcp.*); reach MCP servers through macros (ctx.mcp.call) and ask the owner to grant MCP tools if you need to explore a server's tools.",
    "- For repeatable or scheduled work, prefer a Deterministic Macro (TypeScript calling stateless MCP tools via ctx.mcp.call, saved with helm_macro_save) over re-running LLM loops. Test it with helm_macro_run and inspect helm_macro_runs.",
    "- Never call ctx.mcp.call inside a loop over rows (N+1). Use one batch/aggregate/filter tool call; macros are capped by budget.maxMcpCalls and maxCallsPerTool.",
    "- If a backend MCP tool itself causes N+1 queries (_meta.helm warnings), is slow, or lacks a batch capability, file it with helm_report_issue (kind backend_n_plus_one / slow_tool / missing_capability) instead of working around it.",
  ];
  if (webhookUrlTemplate) {
    lines.push(`- Helm Hub is connected. External systems can send events to ${webhookUrlTemplate}; a macro subscribes with a webhook trigger whose topicPattern matches <topic> (\`*\` = one segment, \`**\` = many). helm_hub_info has details.`);
  }
  lines.push("", "### Registered MCP servers");
  if (!mcpServers.length) {
    lines.push("- None enabled. If the owner wants data from another system, ask them to register its MCP server in Integrations.");
  } else {
    for (const s of mcpServers) {
      lines.push(`- ${s.id} (${s.name}, ${s.transport}): auth ${s.auth}${s.oauthState && s.auth !== "authorized" ? ` [${s.oauthState}]` : ""}; agent access ${accessLabel(s)}`);
      if (s.tools?.length && s.access !== "not_allowed") lines.push(`  tools: ${promptToolNames(s.tools)}`);
    }
    if (canCallMcpTools) lines.push("- Query MCP records/versions/comments in small pages (page_size 10-15) or by specific ids, not 50-row dumps.");
    lines.push("- \"sign-in required\" means the owner must sign in on the server's card in Integrations; \"not in allowedMcpServers\" is an agent setting, not a login problem.");
  }
  return lines.join("\n");
}

const Id = z.object({ id: MacroIdSchema });

export function registerMacroAndHubTools(reg: ToolRegistry, deps: MacroToolDeps): void {
  const { core, store, runner, hub } = deps;

  reg.register({
    name: "helm_macro_list",
    policyName: "helm.macro.list",
    title: "List macros",
    description: "List Deterministic Macros (personal + shared) with recent run health and N+1 warning counts.",
    input: z.object({ scope: MacroScopeSchema.optional(), kind: MacroKindSchema.optional() }),
    readOnly: true,
    riskClass: "read",
    target: (i) => i.scope ?? "all",
    run: async (i) => ({
      items: store.list(i).map((s) => {
        const summary = macroSummary(core, s);
        const { manifest } = summary;
        return {
          id: manifest.id, name: manifest.name, description: manifest.description, kind: manifest.kind, scope: manifest.scope,
          enabled: manifest.enabled, triggers: manifest.triggers, requiredMcps: manifest.requiredMcps,
          lastRunAt: summary.lastRunAt, lastRunStatus: summary.lastRunStatus,
          recentNPlusOneCount: summary.recentNPlusOneCount, recentErrorCount: summary.recentErrorCount,
        };
      }),
    }),
  });

  reg.register({
    name: "helm_macro_get",
    policyName: "helm.macro.get",
    title: "Get macro",
    description: "Read a macro's manifest, code, and UI code.",
    input: Id,
    readOnly: true,
    riskClass: "read",
    target: (i) => i.id,
    run: async (i) => ({ source: store.require(i.id), summary: macroSummary(core, store.require(i.id)) }),
  });

  reg.register({
    name: "helm_macro_save",
    policyName: "helm.macro.save",
    title: "Save macro",
    description:
      "Create or update a Deterministic Macro. `code` is TypeScript exporting `run(ctx)` (headless) or `render(ctx)` + optional `onAction(action, payload, ctx)` (UI). " +
      "ctx has mcp.call(serverId, tool, args), kv.get/set/delete/list, notify({title, body}), emit(topic, payload), log(...), input, event. " +
      "No fetch/process/imports. Syntax errors are rejected; N+1 lint warnings are returned.",
    input: MacroSourceSchema.omit({ repoPath: true }),
    riskClass: "low_write",
    target: (i) => i.manifest.id,
    run: async (i) => {
      const res = store.save(i);
      return { source: res.source, warnings: res.warnings, ...(res.commitSha ? { commitSha: res.commitSha } : {}) };
    },
  });

  reg.register({
    name: "helm_macro_run",
    policyName: "helm.macro.run",
    title: "Run macro",
    description: "Run a macro's run(ctx) now with optional input (ctx.input) and a test event (ctx.event). Returns status, result, logs, telemetry (MCP calls, SQL count, rows) and N+1 warnings.",
    input: Id.extend({
      input: z.record(z.string(), z.unknown()).optional(),
      event: z.record(z.string(), z.unknown()).optional(),
    }),
    target: (i) => i.id,
    run: async (i, ctx) => {
      const run = await runner.run(i.id, {
        trigger: { kind: "manual", ...(i.event ? { event: i.event } : {}) },
        input: i.input,
        allowServer: serverGuardFor(core, ctx),
      });
      return { run };
    },
  });

  reg.register({
    name: "helm_macro_render",
    policyName: "helm.macro.render",
    title: "Render UI macro",
    description:
      "Render a UI macro (kind \"ui\") exactly as Helm's Macros tab would, with optional params (ctx.input). Returns runId, mode, spec (structured) or initialData (sandbox), " +
      "telemetry (MCP calls, SQL count, rows, N+1 warnings), durationMs and error. Use it to verify a dashboard shows real rows with zero N+1s before handing it to the owner.",
    input: Id.extend({ params: z.record(z.string(), z.unknown()).optional() }),
    readOnly: true,
    riskClass: "read",
    target: (i) => i.id,
    run: async (i, ctx) => runner.renderUi(i.id, i.params ?? {}, { allowServer: serverGuardFor(core, ctx) }),
  });

  reg.register({
    name: "helm_macro_runs",
    policyName: "helm.macro.runs",
    title: "Macro runs",
    description: "Inspect recent macro runs (newest first): status, logs, MCP call counts, SQL counts, rows and N+1 warnings.",
    input: z.object({
      macroId: MacroIdSchema.optional(),
      status: MacroRunStatusSchema.optional(),
      limit: z.number().int().min(1).max(100).default(10),
    }),
    readOnly: true,
    riskClass: "read",
    target: (i) => i.macroId ?? "all",
    run: async (i) => ({ items: core.macroRuns.list(i) }),
  });

  reg.register({
    name: "helm_macro_delete",
    policyName: "helm.macro.delete",
    title: "Delete macro",
    description: "Delete a personal macro (its code and manifest; run history is kept).",
    input: Id,
    riskClass: "low_write",
    target: (i) => i.id,
    run: async (i) => ({ deleted: store.delete(i.id) }),
  });

  reg.register({
    name: "helm_macro_publish",
    policyName: "helm.macro.publish",
    title: "Publish macro",
    description: "Publish a personal macro to the org's shared macros repo on Helm Hub (moves it to scope `shared`).",
    input: Id.extend({ message: z.string().trim().min(1).optional() }),
    riskClass: "external_comms",
    target: (i) => i.id,
    run: async (i) => {
      const res = store.publishToShared(i.id, hub.gitSync(), i.message);
      return { manifest: res.manifest, commitSha: res.commitSha, pushed: res.pushed, ...(res.error ? { error: res.error } : {}) };
    },
  });

  reg.register({
    name: "helm_hub_info",
    policyName: "helm.hub.info",
    title: "Helm Hub info",
    description: "Helm Hub connection status, the universal webhook URL (<webhookBaseUrl>/<topic>) for event-triggered macros, proxy settings, and enabled MCP servers with OAuth status and whether you may call each one.",
    input: z.object({}),
    readOnly: true,
    riskClass: "read",
    target: () => "hub",
    run: async (_i, ctx) => {
      const status = hub.getStatus();
      const role = ctx.roleId ? core.getRole(ctx.roleId) : undefined;
      const identity = status.identity;
      return {
        configured: status.configured,
        connected: status.connected,
        url: status.url,
        error: status.error,
        user: identity ? { userId: identity.userId, name: identity.name, email: identity.email, role: identity.role } : null,
        webhookUrlTemplate: hub.webhookUrlTemplate() ?? null,
        webhookHelp: hub.webhookUrlTemplate()
          ? "POST JSON to the URL with your topic (e.g. github.pull_request.opened). Add a macro trigger { kind: 'webhook', topicPattern: 'github.pull_request.*' }; use dedupe 'once_globally' for org-wide side effects."
          : "Connect Helm Hub in Settings to get a webhook URL.",
        proxy: { llm: status.config.proxyLlm, dictation: status.config.proxyDictation },
        allowedProviders: identity?.allowedProviders ?? [],
        mcpServers: mcpServerInventory(deps.mcpClients.list(), deps.mcpOAuthStatus, ctx.roleId ? role ?? { allowedMcpServers: [] } : undefined),
        ...(role ? { canCallMcpTools: roleHasMcpTools(role) } : {}),
      };
    },
  });

  reg.register({
    name: "helm_report_issue",
    policyName: "helm.issue.report",
    title: "Report issue",
    description:
      "File a structured issue (backend_n_plus_one, slow_tool, missing_capability, macro_bug, helm_bug, feature_request) with severity, title, description and optional macroId/runId/mcpServerId/mcpTool/attachments. Saved locally and synced to Helm Hub. Never include credentials.",
    input: IssueReportInputSchema,
    riskClass: (i) => ((i.attachments?.length ?? 0) > 0 ? "external_comms" : "low_write"),
    target: (i) => i.mcpServerId ?? i.macroId ?? i.kind,
    run: async (i) => {
      if (i.macroId && !MacroIdSchema.safeParse(i.macroId).success) throw new HelmError("bad_request", `invalid macroId ${i.macroId}`);
      return { issue: await hub.createIssue(i) };
    },
  });
}
