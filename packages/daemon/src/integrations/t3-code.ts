import { HelmError, type HelmCore } from "@helm/core";
import {
  mergeT3CodeConfig, T3_CODE_SETTING_KEY, T3CodeConfig, T3CodeConnectInput,
  type AgentRole, type McpServerConfig, type T3CodeConfigPatch, type T3CodeEnvironment, type T3CodeMcpServer,
  type T3CodeProject, type T3CodeStatus, type Thread,
} from "@helm/protocol";
import { roleAllowsMcpServer } from "../agents/mcp-access";
import type { McpCallOptions, McpCallResult } from "../tools/mcp-client";
import { errorMessage, type Logger } from "../util/log";
import { t3McpPayload } from "./t3-mcp-watcher";

const SETTINGS = "Settings → Integrations → T3 Code";
const STATUS_TIMEOUT_MS = 8_000;

/** A registered MCP server, as far as T3 Code detection cares. */
export interface T3McpServerCandidate {
  id: string;
  name?: string;
  url?: string;
  command?: string;
  args?: readonly string[];
  enabled?: boolean;
  transport?: "stdio" | "http";
}

const T3_NAME = /t3[-_ ]?code/i;
const T3_TOOLS = new Set(["t3_thread_launch", "t3_thread_send", "t3_project_list"]);

/**
 * Registered MCP servers that are T3 Code: matched by id / name / url / command (`t3code`, `t3-code`, `T3 Code`)
 * or by a cached tool list exposing `t3_thread_launch` / `t3_thread_send` / `t3_project_list`.
 */
export function detectT3McpServers(
  servers: readonly T3McpServerCandidate[], cachedTools?: (id: string) => readonly string[] | undefined,
): T3McpServerCandidate[] {
  return servers.filter((server) => {
    if (server.enabled === false) return false;
    const haystack = [server.id, server.name, server.url, server.command, ...(server.args ?? [])].filter(Boolean).join(" ");
    if (T3_NAME.test(haystack)) return true;
    return (cachedTools?.(server.id) ?? []).some((tool) => T3_TOOLS.has(tool));
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => typeof v === "string" && v.trim() ? v.trim() : undefined;

/** Projects from a `t3_project_list` payload (`{ projects: [{ id, title, workspaceRoot }] }`). */
export function parseT3Projects(payload: Record<string, unknown> | undefined): T3CodeProject[] {
  const list = Array.isArray(payload?.projects) ? payload.projects : [];
  return list.flatMap((p): T3CodeProject[] => {
    if (!isRecord(p)) return [];
    const id = str(p.id) ?? str(p.projectId);
    if (!id || p.deletedAt || p.archivedAt) return [];
    const workspaceRoot = str(p.workspaceRoot) ?? str(p.path) ?? "";
    const title = str(p.title) ?? str(p.name) ?? workspaceRoot.split("/").filter(Boolean).at(-1) ?? id;
    const environmentId = str(p.environmentId);
    return [{ id, title, workspaceRoot, ...(environmentId ? { environmentId } : {}) }];
  });
}

/** Linked machines from a `t3_environment_links` payload (`{ environmentId, links: [{ environmentId, label, status }] }`). */
export function parseT3Environments(payload: Record<string, unknown> | undefined): T3CodeEnvironment[] {
  const list = Array.isArray(payload?.links) ? payload.links : Array.isArray(payload?.environments) ? payload.environments : [];
  return list.flatMap((e): T3CodeEnvironment[] => {
    if (!isRecord(e)) return [];
    const id = str(e.environmentId) ?? str(e.id);
    if (!id) return [];
    const status = str(e.status);
    return [{ id, name: str(e.label) ?? str(e.name) ?? id, ...(status ? { status } : {}), ...(id === str(payload?.environmentId) ? { current: true } : {}) }];
  });
}

/** The slice of `McpClientManager` the T3 Code integration uses. */
export interface T3McpAccess {
  list(): McpServerConfig[];
  get(id: string): McpServerConfig | undefined;
  register(input: unknown): McpServerConfig;
  callTool(id: string, tool: string, args?: Record<string, unknown>, opts?: McpCallOptions): Promise<McpCallResult>;
  cachedTools?(id: string): readonly { name: string }[] | undefined;
}

const toServer = (s: T3McpServerCandidate): T3CodeMcpServer => ({
  id: s.id, ...(s.name ? { name: s.name } : {}), ...(s.url ? { url: s.url } : {}),
  ...(s.transport ? { transport: s.transport } : {}), ...(s.enabled !== undefined ? { enabled: s.enabled } : {}),
});

/** Safe display form of an MCP URL (no userinfo / query). */
function displayUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}${u.pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * First-party T3 Code integration: T3 Code is reached only through a
 * registered MCP server (never a local CLI). Holds the delegation defaults,
 * reads live status (projects + linked machines) over MCP, can register /
 * adopt the T3 MCP server, and writes the agent prompt's delegation section.
 */
export class T3CodeIntegration {
  private cache?: { key: string; expiresAt: number; status: Promise<T3CodeStatus> };
  private knownProjects: T3CodeProject[] = [];

  constructor(private readonly deps: {
    core: HelmCore;
    mcp: T3McpAccess;
    /** Stores a pasted bearer token for an inline-connected server. */
    secrets?: { set(name: string, value: string): void };
    logger?: Logger;
    cacheTtlMs?: number;
    timeoutMs?: number;
  }) {}

  getConfig(): T3CodeConfig {
    const stored = T3CodeConfig.safeParse(this.deps.core.settings.get<unknown>(T3_CODE_SETTING_KEY, undefined));
    return stored.success ? stored.data : T3CodeConfig.parse({});
  }

  setConfig(patch: T3CodeConfigPatch): T3CodeConfig {
    const next = mergeT3CodeConfig(this.getConfig(), patch);
    this.deps.core.settings.set(T3_CODE_SETTING_KEY, next);
    this.cache = undefined;
    return next;
  }

  isEnabled(): boolean {
    return this.getConfig().enabled;
  }

  /** Every registered, enabled MCP server that looks like T3 Code (the configured one first). */
  detectedServers(config = this.getConfig()): T3McpServerCandidate[] {
    let servers: McpServerConfig[] = [];
    try {
      servers = this.deps.mcp.list();
    } catch {
      return [];
    }
    const tools = (id: string) => this.deps.mcp.cachedTools?.(id)?.map((t) => t.name);
    const detected = detectT3McpServers(servers, tools);
    const configured = config.mcpServerName ? servers.find((s) => s.id === config.mcpServerName && s.enabled) : undefined;
    return configured ? [configured, ...detected.filter((s) => s.id !== configured.id)] : detected;
  }

  /** The MCP server status / delegation use: the configured one when registered, else the first detected. */
  activeServer(config = this.getConfig()): T3McpServerCandidate | undefined {
    return this.detectedServers(config)[0];
  }

  /** Registered, enabled T3 Code MCP servers this role may call. */
  t3McpServers(role?: Pick<AgentRole, "allowedMcpServers">): T3McpServerCandidate[] {
    return this.detectedServers().filter((server) => !role || roleAllowsMcpServer(role, server.id));
  }

  /** Live MCP status: `t3_project_list` + `t3_environment_links` on the active server (cached briefly). */
  async status(refresh = false): Promise<T3CodeStatus> {
    const config = this.getConfig();
    const server = this.activeServer(config);
    const key = `${config.mcpServerName ?? ""}|${server?.id ?? ""}|${server?.url ?? ""}`;
    const cached = this.cache;
    if (!refresh && cached && cached.key === key && cached.expiresAt > Date.now()) return cached.status;
    const entry = { key, expiresAt: Infinity, status: this.probe(config, server) };
    this.cache = entry;
    const status = await entry.status;
    entry.expiresAt = Date.now() + (this.deps.cacheTtlMs ?? 30_000);
    return status;
  }

  private async call(serverId: string, tool: string): Promise<Record<string, unknown> | undefined> {
    const result = await this.deps.mcp.callTool(serverId, tool, {}, { timeoutMs: this.deps.timeoutMs ?? STATUS_TIMEOUT_MS });
    if (result.isError) throw new Error(result.content.map((b) => b.text ?? "").join("\n").trim().slice(0, 500) || `${tool} returned an error`);
    return t3McpPayload(result);
  }

  private async probe(config: T3CodeConfig, server: T3McpServerCandidate | undefined): Promise<T3CodeStatus> {
    const detectedServers = this.detectedServers(config).map(toServer);
    const base = { detectedServers, projects: [], environments: [] };
    if (!server) {
      const missing = config.mcpServerName && !this.deps.mcp.get(config.mcpServerName)
        ? `MCP server '${config.mcpServerName}' is not registered on this pod.`
        : config.mcpServerName ? `MCP server '${config.mcpServerName}' is disabled.` : "No T3 Code MCP server is connected.";
      return { connected: false, ...base, error: `${missing} Connect one in ${SETTINGS}.` };
    }
    const serverUrl = displayUrl(server.url);
    const ident = { serverName: server.id, ...(serverUrl ? { serverUrl } : {}) };
    const [projects, environments] = await Promise.allSettled([this.call(server.id, "t3_project_list"), this.call(server.id, "t3_environment_links")]);
    if (projects.status === "rejected") {
      const error = errorMessage(projects.reason);
      this.deps.logger?.warn("T3 Code MCP status check failed", { area: "t3", serverId: server.id, error });
      return { connected: false, ...ident, ...base, error };
    }
    const parsed = parseT3Projects(projects.value);
    this.knownProjects = parsed;
    return {
      connected: true, ...ident, ...base, projects: parsed,
      environments: environments.status === "fulfilled" ? parseT3Environments(environments.value) : [],
    };
  }

  /**
   * Adopt a registered T3 Code MCP server (`serverName` only) or register /
   * update an HTTP one (`url`, optional bearer token or OAuth), then enable
   * T3 Code on it.
   */
  async connect(raw: unknown): Promise<{ config: T3CodeConfig; status: T3CodeStatus; server: McpServerConfig }> {
    const input = T3CodeConnectInput.parse(raw);
    const existing = this.deps.mcp.get(input.serverName);
    let server: McpServerConfig;
    if (!input.url) {
      if (!existing) throw new HelmError("bad_request", `No MCP server '${input.serverName}' is registered. Pass its MCP URL to connect it.`);
      if (input.bearerToken || input.oauth !== undefined) throw new HelmError("bad_request", "Pass the MCP URL along with a token or OAuth setting.");
      server = existing.enabled ? existing : this.deps.mcp.register({ ...existing, enabled: true });
    } else {
      if (existing && existing.transport !== "http") throw new HelmError("bad_request", `MCP server '${input.serverName}' is a stdio server. Pick another name.`);
      const headers = { ...(existing?.headers ?? {}) };
      if (input.bearerToken) {
        if (!this.deps.secrets) throw new HelmError("bad_request", "This pod cannot store MCP tokens.");
        const secretName = `mcp_${input.serverName.replaceAll("-", "_")}_token`;
        this.deps.secrets.set(secretName, input.bearerToken.replace(/^Bearer\s+/i, ""));
        headers.Authorization = `Bearer \${secret:${secretName}}`;
      }
      if (input.oauth) delete headers.Authorization;
      server = this.deps.mcp.register({
        ...(existing ?? {}),
        id: input.serverName,
        name: existing?.name || "T3 Code",
        transport: "http",
        url: input.url,
        headers,
        enabled: true,
        ...(input.oauth !== undefined ? { oauth: { ...(existing?.oauth ?? {}), enabled: input.oauth } } : {}),
      });
    }
    const config = this.setConfig({ enabled: true, mcpServerName: server.id });
    this.deps.logger?.info("T3 Code MCP server connected", { area: "t3", serverId: server.id, adopted: !input.url });
    return { config, status: await this.status(true), server };
  }

  /**
   * Learn the project list from an agent's own `mcp_call t3_project_list` on the
   * active T3 server (same machine: no `environmentId`), so later prompts list them.
   */
  noteProjectList(serverId: string, args: Record<string, unknown> | undefined, raw: McpCallResult): void {
    if (raw.isError || (args && args.environmentId)) return;
    if (this.activeServer()?.id !== serverId) return;
    const parsed = parseT3Projects(t3McpPayload(raw));
    if (parsed.length) this.knownProjects = parsed;
  }

  private matchProject(key: string, projects: readonly T3CodeProject[]): T3CodeProject | undefined {
    const trimmed = key.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    const repoLeaf = lower.includes("/") ? lower.split("/").filter(Boolean).at(-1) : undefined;
    return projects.find((p) => p.id === trimmed || p.workspaceRoot === trimmed)
      ?? projects.find((p) => p.title.toLowerCase() === lower)
      ?? (repoLeaf ? projects.find((p) => p.title.toLowerCase() === repoLeaf || p.workspaceRoot.toLowerCase().endsWith(`/${repoLeaf}`)) : undefined);
  }

  /** T3 project for a Helm thread: task/project mapping, then the default, then a discovered name match. */
  projectFor(config: T3CodeConfig, taskId?: Thread["taskId"]): string | undefined {
    const task = taskId ? this.deps.core.tasks.get(taskId) : undefined;
    const helmProject = task?.projectId ? this.deps.core.getProject(task.projectId) : undefined;
    if (task) {
      const mappings = Object.entries(config.projectMappings);
      for (const key of [task.projectId, helmProject?.slug, task.origin?.channelOrRepo]) {
        if (!key) continue;
        const match = mappings.find(([name]) => name === key) ?? mappings.find(([name]) => name.toLowerCase() === key.toLowerCase());
        if (match) return match[1];
      }
    }
    if (config.defaultProject) return config.defaultProject;
    if (task) {
      for (const key of [helmProject?.slug, helmProject?.name, task.origin?.channelOrRepo]) {
        const auto = key ? this.matchProject(key, this.knownProjects) : undefined;
        if (auto) return auto.workspaceRoot || auto.id;
      }
    }
    return undefined;
  }

  promptSection(role: AgentRole, thread: Thread): string | undefined {
    const config = this.getConfig();
    const servers = this.t3McpServers(role);
    if (!servers.length) return undefined;
    const many = servers.length > 1;
    const named = servers.map((s) => s.name && s.name !== s.id ? `${s.id} (${s.name})` : s.id).join(", ");
    const primary = servers[0]!.id;
    const project = this.projectFor(config, thread.taskId);
    const mappings = Object.entries(config.projectMappings);
    const lines: (string | false | undefined)[] = [
      "## T3 Code delegation",
      `T3 Code is connected through the MCP server${many ? "s" : ""} ${named}${many ? `; use ${primary} unless the project lives elsewhere` : ""}.`,
      `For coding, PR, merge, debugging, and repository tasks, delegate to T3 Code with mcp_call on ${primary}: t3_project_list to find the project, t3_environment_links to see linked machines (pass a link's environmentId to act on that machine), t3_thread_launch to start work, t3_thread_send for follow-ups, and t3_thread_read to read results.`,
      `Call these directly with mcp_call (no need for mcp_list_tools). Arguments: t3_thread_launch { title, projectId, message?, workspaceStrategy?: { type: "worktree" | "root" | "existing_worktree", baseRef?, startFromOrigin? }, environmentId? }; t3_thread_send { threadId, message, mode?: "auto" | "queue" | "steer" | "restart", environmentId? }; t3_thread_read { threadId, view?: "messages" | "activity", limit?, environmentId? }; t3_thread_interrupt { threadId, environmentId? }; t3_project_list { environmentId? }; t3_environment_links {}.`,
      "Helm's T3McpWatcher automatically watches every t3_thread_launch and t3_thread_send run, links any opened PR onto the Helm task, and wakes this thread once all work finishes. Share the T3 thread link and end your turn; do not poll t3_thread_wait.",
      "PR & CI tools on T3 Code MCP: do NOT call pull_request_read, pull_request_list, pull_request_create, pull_request_update, pull_request_respond, pull_request_review, pull_request_merge, ci_logs, or ci_rerun directly from Helm — T3 Code rejects external MCP clients without a T3 thread context. Use list_thread_pull_requests (with threadId) to list a thread's PRs, or ask the T3 thread via t3_thread_send to check CI, read/address reviews, or merge. Use helm_task_update (patch.pr) whenever you need to link or update a task's PR.",
      project && `T3 Code project for this thread: ${project}`,
      mappings.length > 0 && `Project map (Helm project or repo → T3 project): ${mappings.map(([k, v]) => `${k} → ${v}`).join("; ")}`,
      this.knownProjects.length > 0 && `Known T3 Code projects: ${this.knownProjects.slice(0, 12).map((p) => `${p.title} (projectId: ${p.id}${p.workspaceRoot ? `, root: ${p.workspaceRoot}` : ""})`).join(", ")}`,
      config.defaultWorktree && `Default worktree base for t3_thread_launch: ${config.defaultWorktree}`,
      config.defaultProvider && `Default provider: ${config.defaultProvider}`,
      config.defaultModel && `Default model: ${config.defaultModel}`,
      config.delegationGuidance,
    ];
    // Keep the project list fresh for later prompts without blocking this one.
    if (!this.cache) void this.status().catch(() => undefined);
    return lines.filter(Boolean).join("\n");
  }
}
