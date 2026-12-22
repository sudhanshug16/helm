import { z } from "zod";
import { Timestamp } from "./common";
import { TaskId, ThreadId } from "./ids";

/**
 * First-party T3 Code integration settings (synced setting `integration.t3_code`).
 *
 * T3 Code is reached only through a registered MCP server (e.g. `t3code` or
 * `t3code_jalebi`). Disabled by default so non-technical / ops workspaces
 * never require T3 Code. When enabled (or when a T3 Code MCP server is
 * already registered), Helm agents get delegation guidance to hand coding,
 * PR, and repository work to T3 Code threads over `mcp_call`.
 */
export const T3_CODE_SETTING_KEY = "integration.t3_code";

const optionalTrimmed = z
  .string()
  .trim()
  .min(1)
  .optional();

/** Registered MCP server id (same shape as `McpServerConfig.id`). */
export const T3McpServerId = z.string().trim().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "Use lowercase letters, digits, - or _ (max 48)");

/**
 * Stored T3 Code settings. Unknown keys (including the legacy CLI-era
 * `binaryPath`, `baseDir`, `waitByDefault`, `waitTimeoutMs`) are stripped on
 * parse so older pods' saved rows keep loading.
 */
export const T3CodeConfig = z.object({
  /** Opt-in switch. Always false by default so T3 Code is never a first-class requirement. */
  enabled: z.boolean().default(false),
  /** Registered MCP server backing T3 Code (e.g. `t3code`, `t3code_jalebi`). Unset → auto-detect. */
  mcpServerName: T3McpServerId.optional().catch(undefined),
  /** Default T3 Code project id or repository path used when a delegation omits `project`. */
  defaultProject: optionalTrimmed,
  /** Map from Helm project id, Helm project slug, or `owner/repo` name to a T3 Code project id or path. */
  projectMappings: z.record(z.string().min(1), z.string().min(1)).default({}),
  /** Optional default T3 provider instance id (e.g. `claudeAgent`, `codex`, `antigravity`). */
  defaultProvider: optionalTrimmed,
  /** Optional default model slug passed with `defaultProvider`. */
  defaultModel: optionalTrimmed,
  /** Optional default git ref for new T3 Code worktree threads (e.g. `origin/main`). */
  defaultWorktree: optionalTrimmed,
  /** Optional custom guidance appended to the agent's T3 Code delegation instructions. */
  delegationGuidance: z.string().trim().min(1).max(2000).optional(),
});
export type T3CodeConfig = z.infer<typeof T3CodeConfig>;

const nullableTrimmed = z.string().trim().min(1).nullish();

/**
 * Partial patch for `integrations.t3_code.set`. Absent keys stay unchanged;
 * `null` clears an optional string override.
 */
export const T3CodeConfigPatch = z.object({
  enabled: z.boolean().optional(),
  mcpServerName: T3McpServerId.nullish(),
  defaultProject: nullableTrimmed,
  projectMappings: z.record(z.string().min(1), z.string().min(1)).optional(),
  defaultProvider: nullableTrimmed,
  defaultModel: nullableTrimmed,
  defaultWorktree: nullableTrimmed,
  delegationGuidance: z.string().trim().min(1).max(2000).nullish(),
});
export type T3CodeConfigPatch = z.infer<typeof T3CodeConfigPatch>;

/** Apply a partial T3 Code integration patch without clobbering untouched keys. */
export function mergeT3CodeConfig(current: T3CodeConfig, patch: T3CodeConfigPatch): T3CodeConfig {
  const next: Record<string, unknown> = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return T3CodeConfig.parse(next);
}

/** A T3 Code project, as reported by the MCP server's `t3_project_list`. */
export const T3CodeProject = z.object({
  id: z.string().min(1),
  title: z.string(),
  workspaceRoot: z.string().default(""),
  environmentId: z.string().optional(),
});
export type T3CodeProject = z.infer<typeof T3CodeProject>;

/** A machine linked to the T3 Code server (`t3_environment_links`). */
export const T3CodeEnvironment = z.object({
  id: z.string().min(1),
  name: z.string(),
  status: z.string().optional(),
  current: z.boolean().optional(),
});
export type T3CodeEnvironment = z.infer<typeof T3CodeEnvironment>;

/** A registered MCP server that looks like T3 Code. */
export const T3CodeMcpServer = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  url: z.string().optional(),
  transport: z.enum(["stdio", "http"]).optional(),
  enabled: z.boolean().optional(),
});
export type T3CodeMcpServer = z.infer<typeof T3CodeMcpServer>;

/** Live T3 Code MCP connection snapshot. */
export const T3CodeStatus = z.object({
  connected: z.boolean(),
  /** MCP server the status was read from (configured, else first auto-detected). */
  serverName: z.string().optional(),
  serverUrl: z.string().optional(),
  /** Every registered MCP server that looks like T3 Code. */
  detectedServers: z.array(T3CodeMcpServer).default([]),
  projects: z.array(T3CodeProject).default([]),
  environments: z.array(T3CodeEnvironment).default([]),
  error: z.string().optional(),
  /** Mesh peer pod name when MCP traffic is being relayed over the Helm mesh to that pod's 127.0.0.1. */
  viaPeer: z.string().optional(),
  /** Reachable alternate HTTPS URL on the same host (e.g. Tailscale Serve), found when the configured HTTP URL was refused. */
  suggestedUrl: z.string().optional(),
  /** Copyable command that exposes a loopback-only T3 Code over Tailscale HTTPS. */
  fixCommand: z.string().optional(),
});
export type T3CodeStatus = z.infer<typeof T3CodeStatus>;

/**
 * `integrations.t3_code.connect`: adopt a registered MCP server (`serverName`
 * only) or register / update an HTTP one (`url`, optional bearer token or
 * OAuth), then point T3 Code at it and enable the integration.
 */
export const T3CodeConnectInput = z.object({
  serverName: T3McpServerId.default("t3code"),
  url: z.url().optional(),
  /** Stored in the pod's secret store; the MCP server references it as `Bearer ${secret:…}`. */
  bearerToken: z.string().trim().min(1).optional(),
  /** Per-user OAuth 2.1 sign-in instead of a static token. */
  oauth: z.boolean().optional(),
});
export type T3CodeConnectInput = z.infer<typeof T3CodeConnectInput>;

/** Helm-side lifecycle of a watched / observed T3 Code thread. */
export const T3CodeWatchStatus = z.enum(["watching", "completed", "failed", "cancelled", "timed_out"]);
export type T3CodeWatchStatus = z.infer<typeof T3CodeWatchStatus>;

/**
 * A T3 Code thread linked to a Helm thread (and, through it, a task): either a
 * run Helm is actively watching (`watching`) or one it saw settle. Powers the
 * "T3 running" / "T3 needs input" indicators across Desktop.
 */
export const T3CodeWatch = z.object({
  id: z.string().min(1),
  serverName: z.string().min(1),
  t3ThreadId: z.string().min(1),
  t3RunId: z.string().min(1).optional(),
  environmentId: z.string().min(1).optional(),
  link: z.string().min(1).optional(),
  title: z.string().min(1).optional(),
  helmThreadId: ThreadId,
  taskId: TaskId.optional(),
  status: T3CodeWatchStatus,
  /** Raw T3 status / workState (e.g. "running", "working", "waiting_for_children", "waiting_input", "completed", "failed", "cancelled", "idle", "still running"). */
  t3Status: z.string().min(1).optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type T3CodeWatch = z.infer<typeof T3CodeWatch>;
