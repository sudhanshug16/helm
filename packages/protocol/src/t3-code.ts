import { z } from "zod";

/**
 * Optional T3 Code integration settings (synced setting `integration.t3_code`).
 *
 * Disabled by default so non-technical / ops workspaces never require T3 Code.
 * When enabled on a pod with the `t3` CLI available, Helm agents receive
 * `helm_t3_*` tools and delegation guidance to hand off coding, PR, and
 * repository work to T3 Code threads.
 */
export const T3_CODE_SETTING_KEY = "integration.t3_code";

const optionalTrimmed = z
  .string()
  .trim()
  .min(1)
  .optional();

export const T3CodeConfig = z.object({
  /** Opt-in switch. Always false by default so T3 Code is never a first-class requirement. */
  enabled: z.boolean().default(false),
  /** Optional explicit path to the `t3` executable; auto-detected on PATH / ~/.local/bin when unset. */
  binaryPath: optionalTrimmed,
  /** Optional T3 Code data directory (`--base-dir` / `T3CODE_HOME`). */
  baseDir: optionalTrimmed,
  /** Default T3 Code project id or local repository path used when a call omits `project`. */
  defaultProject: optionalTrimmed,
  /** Map from Helm project id, Helm project slug, or `owner/repo` name to a T3 Code project id or path. */
  projectMappings: z.record(z.string().min(1), z.string().min(1)).default({}),
  /** Optional default T3 provider instance id (e.g. `claudeAgent`, `codex`, `antigravity`). */
  defaultProvider: optionalTrimmed,
  /** Optional default model slug passed with `defaultProvider`. */
  defaultModel: optionalTrimmed,
  /** Optional default git ref for `--worktree` when starting new T3 Code threads (e.g. `origin/main`). */
  defaultWorktree: optionalTrimmed,
  /** Whether `helm_t3_thread_start` / `helm_t3_thread_send` wait for the T3 turn to finish by default. */
  waitByDefault: z.boolean().default(false),
  /** Timeout when waiting for a T3 Code turn (`--wait`). */
  waitTimeoutMs: z.number().int().min(5_000).max(600_000).default(180_000),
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
  binaryPath: nullableTrimmed,
  baseDir: nullableTrimmed,
  defaultProject: nullableTrimmed,
  projectMappings: z.record(z.string().min(1), z.string().min(1)).optional(),
  defaultProvider: nullableTrimmed,
  defaultModel: nullableTrimmed,
  defaultWorktree: nullableTrimmed,
  waitByDefault: z.boolean().optional(),
  waitTimeoutMs: z.number().int().min(5_000).max(600_000).optional(),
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

export const T3CodeProject = z.object({
  id: z.string().min(1),
  title: z.string(),
  workspaceRoot: z.string(),
});
export type T3CodeProject = z.infer<typeof T3CodeProject>;

/** Local detection snapshot of the `t3` CLI and background service on the connected pod. */
export const T3CodeDetection = z.object({
  available: z.boolean(),
  binaryPath: z.string().optional(),
  cliVersion: z.string().optional(),
  serviceSupported: z.boolean().optional(),
  serviceInstalled: z.boolean().optional(),
  serviceVersion: z.string().optional(),
  connectEnabled: z.boolean().optional(),
  lanEnabled: z.boolean().optional(),
  projects: z.array(T3CodeProject).optional(),
  error: z.string().optional(),
});
export type T3CodeDetection = z.infer<typeof T3CodeDetection>;

export const T3CodeThreadSummary = z.object({
  threadId: z.string().min(1),
  projectId: z.string().optional(),
  title: z.string().optional(),
  link: z.string().optional(),
  status: z.string().optional(),
  providerInstanceId: z.string().optional(),
  model: z.string().optional(),
  runtimeMode: z.string().optional(),
  updatedAt: z.string().optional(),
  openPullRequestCount: z.number().int().nonnegative().optional(),
});
export type T3CodeThreadSummary = z.infer<typeof T3CodeThreadSummary>;
