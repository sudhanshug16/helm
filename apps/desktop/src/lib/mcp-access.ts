import { ALL_MCP_SERVERS, globMatch, type AgentRole, type AgentRoleTemplate } from "@helm/protocol";

/** Does this agent's `allowedMcpServers` cover `serverId`? (Mirrors the daemon's check.) */
export function roleCanUseMcpServer(role: Pick<AgentRole, "allowedMcpServers">, serverId: string): boolean {
  return role.allowedMcpServers.some((pattern) => globMatch(pattern, serverId));
}

/** Strip persisted-only fields so a role can be sent back through `agents.upsert`. */
export function roleTemplate(role: AgentRole): AgentRoleTemplate {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...template } = role;
  return template;
}

/** The template that lets `role` use `serverId`: the server added to `allowedMcpServers`. `undefined` when it already can. */
export function grantMcpServerTemplate(role: AgentRole, serverId: string): AgentRoleTemplate | undefined {
  if (roleCanUseMcpServer(role, serverId)) return undefined;
  const template = roleTemplate(role);
  return { ...template, allowedMcpServers: [...template.allowedMcpServers, serverId] };
}

type UpsertAgent = (input: { id: AgentRole["id"]; role: AgentRoleTemplate }) => Promise<{ role: AgentRole }>;

/** Let Helm use a newly registered server when its MCP access was narrowed; returns the updated agent, if any. */
export async function grantMcpServerToHelm(upsertAgent: UpsertAgent, helm: AgentRole | undefined, serverId: string): Promise<AgentRole | undefined> {
  const template = helm && grantMcpServerTemplate(helm, serverId);
  return template ? (await upsertAgent({ id: helm.id, role: template })).role : undefined;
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
