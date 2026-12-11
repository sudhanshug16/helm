import { ALL_MCP_SERVERS, DEFAULT_MAIN_AGENT_ID, globMatch, type AgentRole, type AgentRoleTemplate } from "@helm/protocol";

/** Does this agent's `allowedMcpServers` cover `serverId`? (Mirrors the daemon's check.) */
export function roleCanUseMcpServer(role: Pick<AgentRole, "allowedMcpServers">, serverId: string): boolean {
  return role.allowedMcpServers.some((pattern) => globMatch(pattern, serverId));
}

/** Can this agent call MCP tools directly from chat (`mcp_list_tools` / `mcp_call`)? */
export function roleHasMcpTools(role: Pick<AgentRole, "allowedTools">): boolean {
  return role.allowedTools.some((pattern) => globMatch(pattern, "mcp.x.y"));
}

/** Agents whose `allowedMcpServers` cover `serverId`. */
export function agentsWithMcpAccess<R extends Pick<AgentRole, "allowedMcpServers">>(roles: readonly R[], serverId: string): R[] {
  return roles.filter((role) => roleCanUseMcpServer(role, serverId));
}

/** The pod's general-purpose agents: the default agent, seeded Main, and Orchestrator. */
export function isDefaultAgent(role: Pick<AgentRole, "id" | "slug">, defaultRoleId?: string): boolean {
  return role.id === defaultRoleId || role.id === DEFAULT_MAIN_AGENT_ID || role.slug === "main" || role.slug === "orchestrator";
}

/** Strip persisted-only fields so a role can be sent back through `agents.upsert`. */
export function roleTemplate(role: AgentRole): AgentRoleTemplate {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...template } = role;
  return template;
}

/**
 * The template that lets `role` use `serverId` from chat: the server added to `allowedMcpServers`
 * and `mcp.*` added to `allowedTools` when missing. `undefined` when nothing needs to change.
 */
export function grantMcpServerTemplate(role: AgentRole, serverId: string): AgentRoleTemplate | undefined {
  const needsServer = !roleCanUseMcpServer(role, serverId);
  const needsTools = !roleHasMcpTools(role);
  if (!needsServer && !needsTools) return undefined;
  const template = roleTemplate(role);
  return {
    ...template,
    allowedMcpServers: needsServer ? [...template.allowedMcpServers, serverId] : template.allowedMcpServers,
    allowedTools: needsTools ? [...template.allowedTools, "mcp.*"] : template.allowedTools,
  };
}

type UpsertAgent = (input: { id: AgentRole["id"]; role: AgentRoleTemplate }) => Promise<{ role: AgentRole }>;

/** Grant `serverId` to each of `roles` that can't use it yet; returns the updated roles. */
export async function grantMcpServerToAgents(upsertAgent: UpsertAgent, roles: readonly AgentRole[], serverId: string): Promise<AgentRole[]> {
  const updated: AgentRole[] = [];
  for (const role of roles) {
    const template = grantMcpServerTemplate(role, serverId);
    if (template) updated.push((await upsertAgent({ id: role.id, role: template })).role);
  }
  return updated;
}

/**
 * The template that revokes `serverId` from `role`. If `role` currently uses the `"*"`
 * wildcard, expand it to the other known servers so revoking one server doesn't cut off the rest.
 */
export function revokeMcpServerTemplate(role: AgentRole, serverId: string, allServerIds: readonly string[]): AgentRoleTemplate | undefined {
  if (!roleCanUseMcpServer(role, serverId)) return undefined;
  const template = roleTemplate(role);
  const next = new Set<string>();
  for (const pattern of template.allowedMcpServers) {
    if (pattern === ALL_MCP_SERVERS) {
      for (const id of allServerIds) if (id !== serverId) next.add(id);
    } else if (!globMatch(pattern, serverId)) {
      next.add(pattern);
    }
  }
  return { ...template, allowedMcpServers: [...next] };
}

/** Toggle a single agent's access to `serverId` (grants `mcp.*` tools automatically when enabling). */
export async function setAgentMcpServerAccess(
  upsertAgent: UpsertAgent, role: AgentRole, serverId: string, allow: boolean, allServerIds: readonly string[],
): Promise<AgentRole | undefined> {
  const template = allow ? grantMcpServerTemplate(role, serverId) : revokeMcpServerTemplate(role, serverId, allServerIds);
  return template ? (await upsertAgent({ id: role.id, role: template })).role : undefined;
}

/** Sync all agents so exactly `allowedRoleIds` have access to `serverId`. */
export async function syncMcpServerAgentAccess(
  upsertAgent: UpsertAgent, roles: readonly AgentRole[], serverId: string, allowedRoleIds: ReadonlySet<string>, allServerIds: readonly string[],
): Promise<AgentRole[]> {
  const updated: AgentRole[] = [];
  for (const role of roles) {
    const next = await setAgentMcpServerAccess(upsertAgent, role, serverId, allowedRoleIds.has(role.id), allServerIds);
    if (next) updated.push(next);
  }
  return updated;
}

/* --------------------------- Agent form selection -------------------------- */

export function allowsAllMcpServers(value: readonly string[]): boolean {
  return value.includes(ALL_MCP_SERVERS);
}

/** Toggle the "All enabled MCP servers (`*`)" switch: on → `["*"]`; off → the explicit picks (none). */
export function setAllMcpServers(value: readonly string[], all: boolean): string[] {
  return all ? [ALL_MCP_SERVERS] : value.filter((id) => id !== ALL_MCP_SERVERS);
}

/** Toggle one server in an explicit selection. */
export function toggleMcpServer(value: readonly string[], serverId: string, on: boolean): string[] {
  const rest = value.filter((id) => id !== serverId);
  return on ? [...rest, serverId] : rest;
}
