import { HelmError, type HelmCore } from "@helm/core";
import {
  DEFAULT_MAIN_AGENT_ID,
  AgentRoleTemplate, ConnectorConfig, ConnectorId, EventRoutingRule, InboundEventStatus,
  JsonObject, McpServerConfig, ModelConfig, RpcMethods, RuleId, SecretRequestInput, TaskDomain, newId,
  type ConnectorConfig as Connector, type DiagnosticsResult,
} from "@helm/protocol";
import { z } from "zod";
import { SecretStore } from "../secrets";
import type { SecretRequestManager } from "../secrets/secret-requests";
import type { ToolContext, ToolRegistry } from "./tool-registry";
import type { HelmDaemon } from "../server";

const Empty = z.object({});
const Id = z.string().min(1);
const TOKEN = /\b(?:xox[a-z]-|xapp-|gh[pousr]_|github_pat_|sk-)[a-z0-9_-]+/gi;
const SECRET_KEY = /(token|secret|password|api[_-]?key|private[_-]?key|signing[_-]?key|authorization)$/i;
const useSecretCard = "Use helm_request_secret to collect credentials, then supply a secret:name reference.";

export function redactTokens(text: string): string {
  return text.replace(TOKEN, "[redacted]");
}

function hasInlineToken(value: unknown): boolean {
  if (typeof value === "string") return !SecretStore.isRef(value) && redactTokens(value) !== value;
  if (value && typeof value === "object") return Object.entries(value).some(([key, entry]) =>
    (typeof entry === "string" && SECRET_KEY.test(key) && !SecretStore.isRef(entry)) || hasInlineToken(entry));
  return false;
}

function redactConfig(value: unknown): unknown {
  if (typeof value === "string") return SecretStore.isRef(value) ? value : "[redacted]";
  if (Array.isArray(value)) return value.map(redactConfig);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redactConfig(entry)]));
  return value;
}

function connectorView(connector: Connector) {
  return {
    ...connector,
    config: redactConfig(connector.config),
    statusMessage: connector.statusMessage && redactTokens(connector.statusMessage),
  };
}

function mcpView(server: z.output<typeof McpServerConfig>) {
  return { ...server, headers: redactConfig(server.headers), env: redactConfig(server.env) };
}

const ConnectorInput = ConnectorConfig.pick({ id: true, kind: true, name: true }).partial().extend({
  enabled: z.boolean().optional(),
  config: JsonObject.optional(),
}).refine((input) => !hasInlineToken(input), useSecretCard);
const SINGLE_CONNECTOR_NAMES = { slack: "Slack", github: "GitHub", cron: "Cron", android: "Android" } as const;
const RoutingInput = EventRoutingRule.partial({ id: true });
const AgentPatch = AgentRoleTemplate.omit({ policyProfile: true, isDefaultPack: true }).partial().extend({
  defaultDomain: TaskDomain.optional(),
  allowedTools: z.array(z.string()).optional(),
  allowedMcpServers: z.array(z.string()).optional(),
  autoArchiveSideChats: z.boolean().optional(),
  modelConfig: z.object(ModelConfig.shape).partial().optional(),
}).refine((input) => !hasInlineToken(input), useSecretCard);
const McpInput = McpServerConfig.refine((input) => !hasInlineToken(input), useSecretCard);
const EventInput = RpcMethods["events.list"].input.extend({ status: InboundEventStatus.optional() });

interface SelfConfigServices {
  core: HelmCore;
  secretRequests: SecretRequestManager;
  mcpClients: HelmDaemon["mcpClients"];
  discoverAcp: HelmDaemon["discoverAcp"];
  diagnostics: () => Promise<DiagnosticsResult>;
}

export function registerSelfConfigTools(registry: ToolRegistry, s: SelfConfigServices): void {
  const { core } = s;
  function register<I>(
    name: string, description: string, input: z.ZodType<I>, readOnly: boolean,
    run: (input: I, ctx: ToolContext) => unknown,
  ) {
    registry.register({
      name: `helm_${name}`, title: description, description, input, readOnly,
      run: async (p, ctx) => run(p, ctx),
    });
  }

  register("request_secret", "Ask the owner for credentials through a private form. Use a setup URL when known.", SecretRequestInput, true,
    (p, ctx) => {
      const roleId = ctx.roleId ?? core.getDefaultRoleId();
      if (!roleId) throw new HelmError("bad_request", "A secret request needs an agent.");
      return s.secretRequests.createAndWait({
        ...p, roleId, threadId: ctx.threadId, taskId: ctx.taskId, runId: ctx.runId,
      }, ctx.signal);
    });

  register("connector_list", "List connectors and their current status.", Empty, true,
    () => ({ connectors: core.listConnectors().connectors.map(connectorView) }));
  register("connector_upsert", "Create or update a connector. Use secret:name references for credentials.",
    ConnectorInput, false, (p) => {
      const connectors = core.listConnectors().connectors;
      const kind = p.kind;
      const preferred = kind && Object.hasOwn(SINGLE_CONNECTOR_NAMES, kind)
        ? SINGLE_CONNECTOR_NAMES[kind as keyof typeof SINGLE_CONNECTOR_NAMES] : undefined;
      const existing = p.id ? core.events.getConnector(p.id)
        : connectors.find((c) => c.kind === kind && c.name === p.name) ??
          (kind && preferred ? core.events.getConnectorByKind(kind, preferred) : undefined);
      const config = { ...existing?.config, ...p.config };
      if (hasInlineToken(config)) throw new Error(useSecretCard);
      const { connector } = core.upsertConnector({
        connector: ConnectorConfig.parse({
          ...existing, ...p, config,
          id: p.id ?? existing?.id ?? newId("connector"),
        }),
      });
      return { connector: connectorView(connector) };
    });
  register("connector_delete", "Delete a connector and reload its integration.", z.object({ id: ConnectorId }), false,
    (p) => {
      core.deleteConnector(p.id);
      return { ok: true };
    });

  register("routing_list", "List rules in priority order with their agent and project names.", Empty, true,
    () => ({
      rules: core.listRoutingRules().rules.sort((a, b) => b.priority - a.priority).map((rule) => ({
        ...rule,
        targetRoleName: core.getRole(rule.targetRoleId)?.name,
        projectName: rule.projectId ? core.getProject(rule.projectId)?.name : undefined,
      })),
    }));
  register("routing_upsert", "Create or update a rule for matching inbound events.", RoutingInput, false,
    (rule) => {
      if (!core.getRole(rule.targetRoleId)) throw new HelmError("not_found", "Target agent not found.");
      if (rule.projectId && !core.getProject(rule.projectId)) throw new HelmError("not_found", "Target project not found.");
      return core.upsertRoutingRule({ rule });
    });
  register("routing_delete", "Delete a routing rule.", z.object({ id: RuleId }), false,
    (p) => {
      core.deleteRoutingRule(p.id);
      return { ok: true };
    });
  register("event_list", "List recent inbound events by source and status.", EventInput, true,
    (p) => {
      const { items, nextCursor } = core.listEvents(p);
      return {
        items: items.map(({ payload: _payload, ...event }) => ({ ...event, summary: redactTokens(event.summary) })),
        nextCursor,
      };
    });

  register("agent_update", "Update Helm's own configuration (model, harness, instructions, pod overrides).", z.object({ id: Id.optional(), patch: AgentPatch }), false,
    ({ patch }) => {
      const role = core.getRole(DEFAULT_MAIN_AGENT_ID);
      if (!role) throw new HelmError("not_found", "Helm agent not found.");
      const changingProvider = patch.modelConfig?.provider && patch.modelConfig.provider !== role.modelConfig.provider;
      const modelConfig = changingProvider ? patch.modelConfig : { ...role.modelConfig, ...patch.modelConfig };
      return core.upsertRole({ id: role.id, role: { ...role, ...patch, modelConfig } });
    });
  register("acp_discover", "Discover available local agent harnesses.", z.object({ refresh: z.boolean().optional() }), true,
    async (p) => ({ agents: await s.discoverAcp(p.refresh) }));

  register("mcp_server_list", "List registered MCP servers.", Empty, true,
    () => ({ servers: s.mcpClients.list().map(mcpView) }));
  register("mcp_server_upsert", "Register or replace an MCP server. Use secret:name for credentials.", McpInput, false,
    (p, ctx) => ({ server: mcpView(s.mcpClients.register({ ...p, registeredBy: ctx.roleId ?? "owner" })) }));
  register("mcp_server_remove", "Remove an MCP server.", z.object({ id: Id }), false,
    (p) => ({ ok: s.mcpClients.remove(p.id) }));
  register("diagnostics", "Check connectors, routing, credentials, and recent run failures.", Empty, true, s.diagnostics);
}
