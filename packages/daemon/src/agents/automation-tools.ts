import { HelmError, type HelmCore } from "@helm/core";
import {
  IssueReportInputSchema,
  AutomationIdSchema,
  AutomationKindSchema,
  AutomationRunStatusSchema,
  AutomationScopeSchema,
  AutomationSourceSchema,
  type AutomationSource,
  type AutomationSummary,
} from "@helm/protocol";
import { z } from "zod";
import type { HubClient } from "../hub/client";
import type { AutomationRunner, AutomationServerGuard } from "../automations/runner";
import type { AutomationStore } from "../automations/store";
import type { McpClientManager } from "../tools/mcp-client";
import { promptToolNames } from "./mcp-compact";
import { mcpAccessDeniedMessage, mcpServerInventory, roleAllowsMcpServer, type McpOAuthStatusFn, type McpServerAccessInfo } from "./mcp-access";
import type { SecretRequestManager } from "../secrets/secret-requests";
import { hashCardContent, isOutsideEventTurn, runOrProposeLastingChange } from "./external-event-guard";
import type { ToolContext, ToolRegistry } from "./tool-registry";

export interface AutomationToolDeps {
  core: Pick<HelmCore, "automationRuns" | "getRole"> & Partial<Pick<HelmCore, "runs" | "getDefaultRoleId" | "startedByOutsideEvent">>;
  store: AutomationStore;
  runner: AutomationRunner;
  hub: HubClient;
  mcpClients: Pick<McpClientManager, "list">;
  /** OAuth sign-in state per MCP server (for `helm_hub_info`). */
  mcpOAuthStatus?: McpOAuthStatusFn;
  secretRequests?: SecretRequestManager;
}

/** `AutomationSummary` (manifest + recent run health) for one automation. */
export function automationSummary(core: Pick<HelmCore, "automationRuns">, source: AutomationSource): AutomationSummary {
  const health = core.automationRuns.health(source.manifest.id);
  return {
    manifest: source.manifest,
    lastRunAt: health.lastRunAt,
    lastRunStatus: health.lastRunStatus,
    recentNPlusOneCount: health.recentNPlusOneCount,
    recentErrorCount: health.recentErrorCount,
  };
}

/** An agent may only reach MCP servers in its `allowedMcpServers`; the owner may reach any. */
export function serverGuardFor(core: Pick<HelmCore, "getRole">, ctx: ToolContext): AutomationServerGuard | undefined {
  if (!ctx.roleId) return undefined;
  const role = core.getRole(ctx.roleId);
  const guard: AutomationServerGuard = (serverId) => !!role && roleAllowsMcpServer(role, serverId);
  guard.deniedMessage = (ids) => mcpAccessDeniedMessage(role?.slug ?? String(ctx.roleId), ids);
  return guard;
}

export interface AutomationPromptOptions {
  /** The person's Hub webhooks can start Helm. */
  hubConnected?: boolean;
  /** Enabled MCP servers with auth status and this agent's access (see `mcpServerInventory`). */
  mcpServers?: McpServerAccessInfo[];
}

function accessLabel(s: McpServerAccessInfo): string {
  return s.access === "not_allowed" ? "not in allowedMcpServers — ask owner to enable in Edit Agent → MCP servers" : "allowed";
}

/** System-prompt section: Scripted Apps for dashboards, headless Automations, MCP server inventory, anti-N+1 rules, hub webhook URL. */
export function appsAndAutomationsPromptSection(opts: AutomationPromptOptions = {}): string {
  const { hubConnected, mcpServers = [] } = opts;
  const lines = [
    "## Apps & Automations (Anti-N+1 Guidelines)",
    "- Helm has two kinds of scripts, both saved with helm_automation_save: Apps (manifest kind \"ui\": interactive internal tools with a UI, listed under Apps → Scripted) and Automations (manifest kind \"headless\": scripts with no UI that you run as a tool with helm_automation_run, listed under Apps → Automations).",
    "- Dashboards, admin screens, tables, list views, reports, internal tools: build an App (kind \"ui\"; uiMode \"structured\" returning header/metrics/filters/table/detail/form/chart blocks from render(ctx), or uiMode \"sandbox\"). After saving, verify it live with helm_automation_render: real rows, no error, and zero N+1 warnings in telemetry before handing it to the owner. Do not propose standalone backend endpoints or static snapshots when a registered MCP server already exposes the data.",
    "- Before writing App or Automation code, know the tools: use the server's tools line below when present, else call mcp_list_tools (compact; pass tool for one full schema). Call schema_describe via mcp_call when the server has generic read tools like records_query / records_aggregate.",
    "- For work that repeats, prefer an Automation (kind \"headless\": TypeScript calling stateless MCP tools via ctx.mcp.call) over doing it by hand each time. Test it with helm_automation_run and inspect helm_automation_runs.",
    "- Nothing starts an Automation by itself. For \"every day at 9\", \"remind me tomorrow\" or \"when a pull request is merged\" use helm_schedule_save: it starts you, and you run the Automation and tell the owner what matters. Its ctx.kv stays on the computer that ran it, so a schedule for one that uses ctx.kv names its `computer`.",
    "- Never call ctx.mcp.call inside a loop over rows (N+1). Use one batch/aggregate/filter tool call; Apps & Automations are capped by budget.maxMcpCalls and maxCallsPerTool.",
    "- If a backend MCP tool itself causes N+1 queries (_meta.helm warnings), is slow, or lacks a batch capability, file it with helm_report_issue (kind backend_n_plus_one / slow_tool / missing_capability) instead of working around it.",
  ];
  if (hubConnected) {
    lines.push("- Helm Hub is connected. Events that reach the owner's own webhooks there can start you: helm_schedule_save with an `event` topic such as `github.pull_request.*`. helm_hub_info lists the webhooks; the owner adds one in Settings → Integrations.");
  }
  lines.push("", "### Registered MCP servers");
  if (!mcpServers.length) {
    lines.push("- None enabled. If the owner wants data from another system, ask them to register its MCP server in Integrations.");
  } else {
    for (const s of mcpServers) {
      lines.push(`- ${s.id} (${s.name}, ${s.transport}): auth ${s.auth}${s.oauthState && s.auth !== "authorized" ? ` [${s.oauthState}]` : ""}; agent access ${accessLabel(s)}`);
      if (s.tools?.length && s.access !== "not_allowed") lines.push(`  tools: ${promptToolNames(s.tools)}`);
    }
    lines.push("- Query MCP records/versions/comments in small pages (page_size 10-15) or by specific ids, not 50-row dumps.");
    lines.push("- \"sign-in required\" means the owner must sign in on the server's card in Integrations; \"not in allowedMcpServers\" is an agent setting, not a login problem.");
  }
  return lines.join("\n");
}

const Id = z.object({ id: AutomationIdSchema });
const SaveInput = AutomationSourceSchema.omit({ repoPath: true });

export function registerAutomationAndHubTools(reg: ToolRegistry, deps: AutomationToolDeps): void {
  const { core, store, runner, hub } = deps;

  reg.register({
    name: "helm_automation_list",
    title: "List automations",
    description: "List Apps (kind ui) and Automations (kind headless), personal + shared, with recent run health and N+1 warning counts.",
    input: z.object({ scope: AutomationScopeSchema.optional(), kind: AutomationKindSchema.optional() }),
    readOnly: true,
    run: async (i) => ({
      items: store.list(i).map((s) => {
        const summary = automationSummary(core, s);
        const { manifest } = summary;
        return {
          id: manifest.id, name: manifest.name, description: manifest.description, kind: manifest.kind, scope: manifest.scope,
          enabled: manifest.enabled, requiredMcps: manifest.requiredMcps,
          lastRunAt: summary.lastRunAt, lastRunStatus: summary.lastRunStatus,
          recentNPlusOneCount: summary.recentNPlusOneCount, recentErrorCount: summary.recentErrorCount,
        };
      }),
    }),
  });

  reg.register({
    name: "helm_automation_get",
    title: "Get automation",
    description: "Read an App's or Automation's manifest, code, and UI code.",
    input: Id,
    readOnly: true,
    run: async (i) => {
      const source = store.require(i.id);
      const { manifest: _, ...summary } = automationSummary(core, source);
      return { source, summary };
    },
  });

  reg.register({
    name: "helm_automation_save",
    title: "Save automation",
    description:
      "Create or update an App (kind ui) or Automation (kind headless). `code` is TypeScript exporting `run(ctx)` (headless) or `render(ctx)` + optional `onAction(action, payload, ctx)` (UI). " +
      "ctx has mcp.call(serverId, tool, args), kv.get/set/delete/list, log(...), input, event. Return what was found: the result comes back to you, and ctx.notify({title, body}) only writes it in the run's log. " +
      "It does not start by itself: helm_schedule_save does that. No fetch/process/imports. Syntax errors are rejected; N+1 lint warnings are returned.",
    input: SaveInput,
    run: async (i, ctx) =>
      runOrProposeLastingChange(
        { core, secretRequests: deps.secretRequests },
        ctx,
        {
          title: `Save automation "${i.manifest.name}"?`,
          summary: `Would save local script "${i.manifest.id}".`,
        },
        () => {
          const dropped = store.legacyTriggers(i.manifest.id, i.manifest.scope);
          const res = store.save(i);
          return {
            source: res.source,
            warnings: res.warnings,
            ...(res.commitSha ? { commitSha: res.commitSha } : {}),
            ...(dropped.length ? {
              removedTriggers: dropped,
              note: `Removed old schedules/webhooks from automation.json that automations no longer run on their own: ${dropped.join(", ")}. Tell the owner and offer to create a schedule with helm_schedule_save for them.`,
            } : {}),
          };
        },
      ),
  });

  reg.register({
    name: "helm_automation_run",
    title: "Run automation",
    description: "Run an Automation's run(ctx) now with optional input (ctx.input) and an event (ctx.event). Returns status, result, logs, telemetry (MCP calls, SQL count, rows) and N+1 warnings.",
    input: Id.extend({
      input: z.record(z.string(), z.unknown()).optional(),
      event: z.record(z.string(), z.unknown()).optional(),
    }),
    run: async (i, ctx) => {
      // The owner's switch also holds for a schedule that runs it.
      if (!store.require(i.id).manifest.enabled) throw new HelmError("bad_request", `${i.id} is switched off. The owner can switch it on in Apps → Automations.`);
      const run = await runner.run(i.id, {
        trigger: { kind: "manual", ...(i.event ? { event: i.event } : {}) },
        input: i.input,
        allowServer: serverGuardFor(core, ctx),
      });
      return { run };
    },
  });

  reg.register({
    name: "helm_automation_render",
    title: "Render App",
    description:
      "Render an App (kind \"ui\") exactly as Helm's Apps section would, with optional params (ctx.input). Returns runId, mode, spec (structured) or initialData (sandbox), " +
      "telemetry (MCP calls, SQL count, rows, N+1 warnings), durationMs and error. Use it to verify a dashboard shows real rows with zero N+1s before handing it to the owner.",
    input: Id.extend({ params: z.record(z.string(), z.unknown()).optional() }),
    readOnly: true,
    run: async (i, ctx) => runner.renderUi(i.id, i.params ?? {}, { allowServer: serverGuardFor(core, ctx) }),
  });

  reg.register({
    name: "helm_automation_runs",
    title: "Automation runs",
    description: "Inspect recent App and Automation runs (newest first): status, logs, MCP call counts, SQL counts, rows and N+1 warnings.",
    input: z.object({
      automationId: AutomationIdSchema.optional(),
      status: AutomationRunStatusSchema.optional(),
      limit: z.number().int().min(1).max(100).default(10),
    }),
    readOnly: true,
    run: async (i) => ({ items: core.automationRuns.list(i) }),
  });

  reg.register({
    name: "helm_automation_delete",
    title: "Delete automation",
    description: "Delete a personal App or Automation (its code and manifest; run history is kept).",
    input: Id,
    run: async (i, ctx) =>
      runOrProposeLastingChange(
        { core, secretRequests: deps.secretRequests },
        ctx,
        {
          title: `Delete automation "${i.id}"?`,
          summary: `Would delete local script "${i.id}".`,
        },
        () => ({ deleted: store.delete(i.id) }),
      ),
  });

  reg.register({
    name: "helm_automation_publish",
    title: "Publish automation",
    description: "Publish a personal App or Automation to the org's shared automations repo on Helm Hub (moves it to scope `shared`). Only a Hub admin can. Always asks the person with Helm's own confirmation card first.",
    input: Id.extend({ message: z.string().trim().min(1).optional() }),
    run: async (i, ctx) => {
      const source = store.require(i.id);
      const describePublish = () => {
        const latest = store.get(i.id);
        if (!latest) return null;
        return {
          contentHash: hashCardContent({ manifest: latest.manifest, code: latest.code, message: i.message ?? "" }),
          title: `Share "${latest.manifest.name}" with your company?`,
          summary: `Would publish your personal automation "${latest.manifest.id}" to your company's shared repo on Helm Hub.`,
        };
      };
      const snapshot = describePublish()!;
      if (isOutsideEventTurn(core, ctx)) {
        return runOrProposeLastingChange(
          { core, secretRequests: deps.secretRequests },
          ctx,
          {
            title: snapshot.title,
            summary: snapshot.summary,
            confirmWord: "publish",
            describeCurrent: describePublish,
          },
          async () => {
            const res = await store.publishToShared(i.id, hub.gitSync(), i.message);
            return { manifest: res.manifest, commitSha: res.commitSha, pushed: res.pushed, ...(res.error ? { error: res.error } : {}) };
          },
        );
      }
      const activeRun = ctx.runId && core.runs ? core.runs.get(ctx.runId) : undefined;
      const roleId = ctx.roleId ?? core.getDefaultRoleId?.();
      if (!deps.secretRequests || !roleId || !activeRun || activeRun.status !== "running") {
        return {
          ok: false,
          blocked: "requires_user_confirmation",
          message: "Publishing an automation requires the person's confirmation through Helm's question card in an active chat.",
        };
      }
      const answer = await deps.secretRequests.createAndWait(
        {
          roleId,
          threadId: ctx.threadId,
          taskId: ctx.taskId,
          runId: ctx.runId,
          contentHash: snapshot.contentHash,
          title: `Share "${source.manifest.name}" with your company?`,
          reason: `This publishes your personal automation "${source.manifest.id}" to your company's shared repo on Helm Hub. Type "publish" to confirm, or cancel to keep it private.`,
          delivery: "secretRef",
          fields: [
            {
              name: "confirm",
              label: 'Type "publish" to confirm',
              placeholder: "publish",
              secret: false,
              required: true,
            },
          ],
        },
        ctx.signal,
      );
      if (answer.status !== "submitted") {
        return { ok: false, cancelled: true, message: answer.reason || "Publishing was cancelled." };
      }
      const typed = answer.results.confirm?.kind === "value" ? answer.results.confirm.value.trim().toLowerCase() : "";
      if (typed !== "publish" && typed !== "yes") {
        return { ok: false, cancelled: true, message: 'Publishing was not confirmed (expected "publish").' };
      }
      const afterConfirm = describePublish();
      if (!afterConfirm || afterConfirm.contentHash !== snapshot.contentHash) {
        return {
          ok: false,
          cancelled: true,
          changedSinceCard: true,
          message: "The automation changed after the confirmation card was shown. Nothing was published; ask again to confirm the updated automation.",
        };
      }
      const res = await store.publishToShared(i.id, hub.gitSync(), i.message);
      return { manifest: res.manifest, commitSha: res.commitSha, pushed: res.pushed, ...(res.error ? { error: res.error } : {}) };
    },
  });

  reg.register({
    name: "helm_hub_info",
    title: "Helm Hub info",
    description: "Helm Hub connection status, the owner's webhooks whose events can start you, proxy settings, and enabled MCP servers with OAuth status and whether you may call each one.",
    input: z.object({}),
    readOnly: true,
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
        webhooks: status.connected ? (await hub.listWebhooks().catch(() => ({ webhooks: [] }))).webhooks.map(({ name, kind, url, enabled, defaultTopic }) => ({ name, kind, url, enabled, ...(defaultTopic && { topic: defaultTopic }) })) : [],
        webhookHelp: "GitHub events have topics like github.pull_request.opened, Slack ones like slack.message. Any other sender's have the webhook's topic, plus what follows its address (/build/failed adds .build.failed). Give helm_schedule_save such a topic as `event`; `about` is owner/repo for GitHub, the channel for Slack, else the webhook's name.",
        proxy: { agents: status.config.agentMode, dictation: status.config.proxyDictation },
        allowedProviders: identity?.allowedProviders ?? [],
        mcpServers: mcpServerInventory(deps.mcpClients.list(), deps.mcpOAuthStatus, ctx.roleId ? role ?? { allowedMcpServers: [] } : undefined),
      };
    },
  });

  reg.register({
    name: "helm_report_issue",
    title: "Report issue",
    description:
      "File a structured issue (backend_n_plus_one, slow_tool, missing_capability, automation_bug, helm_bug, feature_request) with severity, title, description and optional automationId/runId/mcpServerId/mcpTool/attachments. Saved locally and synced to Helm Hub. Never include credentials.",
    input: IssueReportInputSchema,
    run: async (i) => {
      if (i.automationId && !AutomationIdSchema.safeParse(i.automationId).success) throw new HelmError("bad_request", `invalid automationId ${i.automationId}`);
      return { issue: await hub.createIssue(i) };
    },
  });
}
