import { globMatch, type AgentRole, type McpOAuthStatus, type McpServerConfig } from "@helm/protocol";

/** Does this role's `allowedMcpServers` cover `serverId`? */
export function roleAllowsMcpServer(role: Pick<AgentRole, "allowedMcpServers">, serverId: string): boolean {
  return role.allowedMcpServers.some((p) => globMatch(p, serverId));
}

/** Can this role invoke MCP tools directly (`mcp_list_tools` / `mcp_call`, policy names `mcp.*`)? */
export function roleHasMcpTools(role: Pick<AgentRole, "allowedTools">): boolean {
  return role.allowedTools.some((p) => globMatch(p, "mcp.x.y") || globMatch(p, "mcp.list"));
}

/**
 * The one message an agent sees when `allowedMcpServers` blocks a server. Worded so it can't be
 * mistaken for a missing OAuth sign-in: the fix is an agent setting, not a login.
 */
export function mcpAccessDeniedMessage(agentSlug: string, serverIds: readonly string[]): string {
  return `MCP server(s) not allowed for agent @${agentSlug}: ${serverIds.join(", ")}. Grant access in Edit Agent → MCP servers (or allow "*").`;
}

export type McpAuthLabel = "authorized" | "sign-in required" | "static auth";
export type McpAgentAccess = "allowed" | "not_allowed" | "owner";

/** One registered MCP server as an agent should see it: auth state + whether it may call it. */
export interface McpServerAccessInfo {
  id: string;
  name: string;
  transport: McpServerConfig["transport"];
  auth: McpAuthLabel;
  /** Raw OAuth state for OAuth servers (`authorized`, `expired`, `disconnected`, ...). */
  oauthState?: McpOAuthStatus["state"];
  access: McpAgentAccess;
  /** Tool names already discovered for this server (cached; omitted when not discovered yet or not allowed). */
  tools?: string[];
}

export type McpOAuthStatusFn = (serverId: string) => Pick<McpOAuthStatus, "state"> | undefined;
/** Cached tool names for a server, or undefined when they have not been discovered yet. */
export type McpToolNamesFn = (serverId: string) => readonly string[] | undefined;

/**
 * Enabled MCP servers with auth status and (when `role` is given) whether that agent may call them.
 * `toolNames` adds already-discovered tool names for servers the caller may use.
 */
export function mcpServerInventory(
  servers: readonly McpServerConfig[],
  oauthStatus?: McpOAuthStatusFn,
  role?: Pick<AgentRole, "allowedMcpServers">,
  toolNames?: McpToolNamesFn,
): McpServerAccessInfo[] {
  return servers.filter((s) => s.enabled).map((s) => {
    const oauth = s.transport === "http" && s.oauth?.enabled;
    const state = oauth ? oauthStatus?.(s.id)?.state ?? "disconnected" : undefined;
    const access: McpAgentAccess = !role ? "owner" : roleAllowsMcpServer(role, s.id) ? "allowed" : "not_allowed";
    const tools = access === "not_allowed" ? undefined : toolNames?.(s.id);
    return {
      id: s.id,
      name: s.name || s.id,
      transport: s.transport,
      auth: !oauth ? "static auth" : state === "authorized" ? "authorized" : "sign-in required",
      ...(state ? { oauthState: state } : {}),
      access,
      ...(tools?.length ? { tools: [...tools] } : {}),
    };
  });
}
