import { HelmError, type HelmCore } from "@helm/core";
import {
  mergeT3CodeConfig, T3_CODE_SETTING_KEY, T3CodeConfig, T3CodeThreadSummary,
  type AgentRole, type T3CodeConfigPatch, type T3CodeDetection, type T3CodeProject, type Thread,
} from "@helm/protocol";
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { findExecutable, type Env } from "../acp/presets";
import { roleAllowsMcpServer } from "../agents/mcp-access";
import type { ToolContext, ToolRegistry } from "../agents/tool-registry";
import { childEnv } from "../util/child-path";
import { errorMessage, type Logger } from "../util/log";

export interface T3CodeExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface CommandOptions {
  env: Env;
  stdin?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type T3CodeCommandRunner = (binary: string, argv: string[], options: CommandOptions) => Promise<T3CodeExecResult>;

const runCommand: T3CodeCommandRunner = async (binary, argv, { env, stdin, timeoutMs, signal }) => {
  signal?.throwIfAborted();
  const proc = Bun.spawn([binary, ...argv], {
    env: childEnv(env, binary),
    stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin),
    stdout: "pipe",
    stderr: "pipe",
  });
  // End the local CLI wait even when the CLI ignores SIGTERM.
  const kill = () => { proc.kill("SIGKILL"); };
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  signal?.addEventListener("abort", kill, { once: true });
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    signal?.throwIfAborted();
    if (timedOut) throw new Error(`timed out after ${timeoutMs} ms. A submitted T3 Code turn may still be running`);
    return { exitCode, stdout, stderr };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", kill);
  }
};

const SETTINGS = "Settings → Integrations → T3 Code";
const DISABLED = `T3 Code is disabled. Enable it in ${SETTINGS}.`;
const COMMAND_TIMEOUT_MS = 15_000;
const MAX_SHOW_CHARS = 40_000;

const text = z.string().trim().min(1);
const positional = text.refine((value) => !value.startsWith("-"), "Must not start with a dash");
const message = z.string().min(1);
const statusInput = z.object({ refresh: z.boolean().optional() });
const listInput = z.object({ project: text.optional(), limit: z.number().int().min(1).max(50).optional() });
const startInput = z.object({
  project: positional.optional(), message, title: text.optional(), generateTitle: z.boolean().optional(),
  provider: text.optional(), model: text.optional(),
  options: z.union([
    z.array(text.regex(/^[^=]+=/, "Expected id=value")),
    z.record(text.regex(/^[^=]+$/, "Expected an option id"), z.union([z.string(), z.number(), z.boolean()])),
  ]).optional(),
  worktree: text.optional(), branch: text.optional(), wait: z.boolean().optional(),
});
const sendInput = z.object({ threadId: positional, message, wait: z.boolean().optional() });
const showInput = z.object({ threadId: positional, messages: z.number().int().nonnegative().optional() });
const statusOutput = z.object({
  service: z.object({ supported: z.boolean(), installed: z.boolean(), installedVersion: z.string().nullish() }),
  connect: z.object({ enabled: z.boolean() }),
  lan: z.object({ enabled: z.boolean() }),
});
const threadListExtras = z.object({
  createdAt: z.string().optional().catch(undefined),
  latestRunId: z.string().optional().catch(undefined),
});
const showLink = z.object({ thread: z.object({ link: z.string().nullish() }) });
const threadOutput = z.looseObject({ threadId: z.string().min(1).optional(), link: z.string().nullish() });

const baseDirArgs = (config: T3CodeConfig) => config.baseDir ? ["--base-dir", config.baseDir] : [];

export type T3CodeProjectDiscovery = (config: T3CodeConfig, env: Env) => T3CodeProject[];

const SCRATCH_TITLES = new Set(["no project"]);

/** Read T3 Code's local project catalog (`<baseDir || ~/.t3>/userdata/statev2.sqlite`) read-only. */
export function discoverLocalT3Projects(config: T3CodeConfig, env: Env): T3CodeProject[] {
  const home = env.HOME || env.USERPROFILE || homedir();
  const baseDir = config.baseDir || env.T3CODE_HOME || (home ? join(home, ".t3") : "");
  if (!baseDir) return [];
  const dbPath = join(baseDir, "userdata", "statev2.sqlite");
  if (!existsSync(dbPath)) return [];
  let db: Database | undefined;
  try {
    db = new Database(dbPath, { readonly: true });
    const rows = db
      .query<{ project_id: string; title: string | null; workspace_root: string | null }, []>(
        "SELECT project_id, title, workspace_root FROM projection_projects WHERE deleted_at IS NULL AND workspace_root IS NOT NULL ORDER BY title COLLATE NOCASE",
      )
      .all();
    return rows
      .filter((row) => row.project_id && row.workspace_root && !SCRATCH_TITLES.has((row.title ?? "").trim().toLowerCase()))
      .map((row) => ({
        id: row.project_id,
        title: (row.title ?? "").trim() || row.workspace_root!.split("/").filter(Boolean).at(-1) || row.project_id,
        workspaceRoot: row.workspace_root!,
      }));
  } catch {
    return [];
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
}

/** A registered MCP server, as far as T3 Code detection cares. */
export interface T3McpServerCandidate {
  id: string;
  name?: string;
  url?: string;
  command?: string;
  args?: readonly string[];
  enabled?: boolean;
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

export class T3CodeIntegration {
  private readonly env: Env;
  private readonly runner: T3CodeCommandRunner;
  private readonly projectDiscovery: T3CodeProjectDiscovery;
  private cache?: { binaryPath?: string; baseDir?: string; expiresAt: number; detection: Promise<T3CodeDetection> };
  private knownProjects: T3CodeProject[] = [];

  constructor(private readonly deps: {
    core: HelmCore;
    env?: Env;
    logger?: Logger;
    runner?: T3CodeCommandRunner;
    discoverProjects?: T3CodeProjectDiscovery;
    cacheTtlMs?: number;
    /** Helm's registered MCP servers (to find T3 Code MCP servers). */
    mcpServers?: () => readonly T3McpServerCandidate[];
    /** Cached tool names per MCP server id, when discovered. */
    mcpTools?: (serverId: string) => readonly string[] | undefined;
  }) {
    this.env = deps.env ?? process.env;
    this.runner = deps.runner ?? runCommand;
    this.projectDiscovery = deps.discoverProjects ?? discoverLocalT3Projects;
  }

  getConfig(): T3CodeConfig {
    const stored = T3CodeConfig.safeParse(this.deps.core.settings.get<unknown>(T3_CODE_SETTING_KEY, undefined));
    return stored.success ? stored.data : T3CodeConfig.parse({});
  }

  setConfig(patch: T3CodeConfigPatch): T3CodeConfig {
    const current = this.getConfig();
    const next = mergeT3CodeConfig(current, patch);
    this.deps.core.settings.set(T3_CODE_SETTING_KEY, next);
    if (next.binaryPath !== current.binaryPath || next.baseDir !== current.baseDir) this.cache = undefined;
    return next;
  }

  isEnabled(): boolean {
    return this.getConfig().enabled;
  }

  async detect(refresh = false, configOverride?: T3CodeConfig): Promise<T3CodeDetection> {
    let config: T3CodeConfig;
    try {
      config = configOverride ?? this.getConfig();
    } catch (error) {
      return { available: false, error: errorMessage(error) };
    }
    if (configOverride) return this.probe(config);
    const cached = this.cache;
    if (!refresh && cached && cached.expiresAt > Date.now() &&
        cached.binaryPath === config.binaryPath && cached.baseDir === config.baseDir) {
      return cached.detection;
    }
    const entry = {
      binaryPath: config.binaryPath, baseDir: config.baseDir, expiresAt: Infinity,
      detection: this.probe(config),
    };
    this.cache = entry;
    const detection = await entry.detection;
    entry.expiresAt = Date.now() + (this.deps.cacheTtlMs ?? 30_000);
    return detection;
  }

  private binary(config: T3CodeConfig): string {
    const command = config.binaryPath ? resolve(config.binaryPath) : "t3";
    const path = findExecutable(command, this.env)?.path;
    if (!path) throw new Error(config.binaryPath ? `t3 CLI is missing or not executable at ${command}` : "t3 CLI not found on PATH or in standard install locations");
    return resolve(path);
  }

  private async execute(binary: string, argv: string[], options: Omit<CommandOptions, "env">): Promise<T3CodeExecResult> {
    try {
      return await this.runner(binary, argv, { env: this.env, ...options });
    } catch (error) {
      throw new Error(`t3 ${argv.slice(0, argv[0] === "thread" ? 2 : 1).join(" ")}: ${errorMessage(error)}`);
    }
  }

  private checkExit(command: string, result: T3CodeExecResult): void {
    if (result.exitCode === 0) return;
    const details = [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n").slice(0, 4000);
    throw new Error(`t3 ${command} exited with code ${result.exitCode}${details ? `: ${details}` : ""}`);
  }

  private async probe(config: T3CodeConfig): Promise<T3CodeDetection> {
    let binaryPath: string | undefined;
    let cliVersion: string | undefined;
    try {
      binaryPath = this.binary(config);
      const options = { timeoutMs: COMMAND_TIMEOUT_MS };
      const version = await this.execute(binaryPath, ["--version"], options);
      this.checkExit("--version", version);
      cliVersion = `${version.stdout}\n${version.stderr}`.match(/\bv?(\d+\.\d+\.\d+(?:-[\w.-]+)?(?:\+[\w.-]+)?)\b/)?.[1];
      if (!cliVersion) throw new Error("t3 --version returned an unrecognized version");
      const result = await this.execute(binaryPath, ["status", ...baseDirArgs(config), "--json"], options);
      this.checkExit("status", result);
      const { service, connect, lan } = statusOutput.parse(JSON.parse(result.stdout));
      const projects = this.readDiscoveredProjects(config);
      return {
        available: true, binaryPath, cliVersion,
        serviceSupported: service.supported, serviceInstalled: service.installed, serviceVersion: service.installedVersion ?? undefined,
        connectEnabled: connect.enabled, lanEnabled: lan.enabled,
        ...(projects.length ? { projects } : {}),
      };
    } catch (error) {
      return { available: false, binaryPath, cliVersion, error: errorMessage(error) };
    }
  }

  async test(patch?: T3CodeConfigPatch, project?: string) {
    const config = mergeT3CodeConfig(this.getConfig(), patch ?? {});
    const detection = await this.detect(true, config);
    if (!detection.available) return { ok: false, detection, error: detection.error ?? "t3 CLI not available" };
    const resolved = project ?? config.defaultProject;
    if (!resolved) return { ok: true, detection };
    try {
      const threads = await this.readThreads(config, resolved);
      return { ok: true, detection, sampleThreadCount: threads.length };
    } catch (error) {
      return { ok: false, detection, error: errorMessage(error) };
    }
  }

  private enabledConfig(): T3CodeConfig {
    const config = this.getConfig();
    if (!config.enabled) throw new HelmError("bad_request", DISABLED);
    return config;
  }

  async status(refresh?: boolean): Promise<T3CodeDetection> {
    this.enabledConfig();
    return this.detect(refresh);
  }

  private readDiscoveredProjects(config: T3CodeConfig): T3CodeProject[] {
    try {
      const projects = this.projectDiscovery(config, this.env);
      this.knownProjects = projects;
      return projects;
    } catch {
      return this.knownProjects;
    }
  }

  private matchDiscoveredProject(key: string, projects: readonly T3CodeProject[]): T3CodeProject | undefined {
    const trimmed = key.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    const repoLeaf = lower.includes("/") ? lower.split("/").filter(Boolean).at(-1) : undefined;
    return projects.find((p) => p.id === trimmed || p.workspaceRoot === trimmed)
      ?? projects.find((p) => p.title.toLowerCase() === lower)
      ?? (repoLeaf ? projects.find((p) => p.title.toLowerCase() === repoLeaf || p.workspaceRoot.toLowerCase().endsWith(`/${repoLeaf}`)) : undefined);
  }

  private mappedProject(config: T3CodeConfig, taskId?: ToolContext["taskId"]): string | undefined {
    const task = taskId ? this.deps.core.tasks.get(taskId) : undefined;
    const helmProject = task?.projectId ? this.deps.core.getProject(task.projectId) : undefined;
    if (task) {
      const mappings = Object.entries(config.projectMappings);
      for (const key of [task.projectId, helmProject?.slug, task.origin?.channelOrRepo]) {
        if (!key) continue;
        const match = mappings.find(([name]) => name === key) ??
          mappings.find(([name]) => name.toLowerCase() === key.toLowerCase());
        if (match) return match[1];
      }
    }
    if (config.defaultProject) return config.defaultProject;
    const discovered = this.readDiscoveredProjects(config);
    if (task) {
      for (const key of [helmProject?.slug, helmProject?.name, task.origin?.channelOrRepo]) {
        if (!key) continue;
        const auto = this.matchDiscoveredProject(key, discovered);
        if (auto) return auto.workspaceRoot;
      }
    }
    if (discovered.length === 1) return discovered[0]!.workspaceRoot;
    return undefined;
  }

  resolveProject(explicitProject?: string, ctx?: ToolContext): string {
    const config = this.getConfig();
    if (explicitProject) {
      const discovered = this.readDiscoveredProjects(config);
      const matched = this.matchDiscoveredProject(explicitProject, discovered);
      return matched ? matched.workspaceRoot : explicitProject;
    }
    const project = this.mappedProject(config, ctx?.taskId);
    if (project) return project;
    throw new HelmError("bad_request", `Pass project or configure a default project or project mapping in ${SETTINGS}.`);
  }

  private async readThreads(config: T3CodeConfig, project: string, signal?: AbortSignal): Promise<unknown[]> {
    const result = await this.execute(this.binary(config),
      ["thread", "list", ...baseDirArgs(config), "--project", project, "--json"], { timeoutMs: COMMAND_TIMEOUT_MS, signal });
    this.checkExit("thread list", result);
    return z.array(z.unknown()).parse(JSON.parse(result.stdout));
  }

  async listThreads(input: z.infer<typeof listInput>, ctx?: ToolContext) {
    const config = this.enabledConfig();
    const project = this.resolveProject(input.project, ctx);
    const threads = await this.readThreads(config, project, ctx?.signal);
    return threads.flatMap((entry) => {
      const parsed = T3CodeThreadSummary.safeParse(entry);
      if (!parsed.success) return [];
      return [{ ...threadListExtras.parse(entry), ...parsed.data }];
    }).slice(0, Math.min(input.limit ?? 20, 50));
  }

  async startThread(input: z.infer<typeof startInput>, ctx?: ToolContext) {
    const config = this.enabledConfig();
    const project = this.resolveProject(input.project, ctx);
    if (!positional.safeParse(project).success) throw new HelmError("bad_request", "The T3 Code project must be nonempty and cannot start with a dash.");
    const provider = input.provider ?? config.defaultProvider;
    const model = input.model ?? config.defaultModel;
    const worktree = input.worktree ?? config.defaultWorktree;
    const options = Array.isArray(input.options) ? input.options : Object.entries(input.options ?? {}).map(([id, value]) => `${id}=${value}`);
    if (input.provider && !model) throw new HelmError("bad_request", "Pass a model when specifying a T3 Code provider.");
    if (options.length && (!provider || !model)) throw new HelmError("bad_request", "T3 Code model options require both a provider and a model.");
    const args = [
      ...(input.title ? ["--title", input.title] : []),
      ...(input.generateTitle ? ["--generate-title"] : []),
      ...(provider && model ? ["--provider", provider] : []),
      ...(model ? ["--model", model] : []),
      ...options.flatMap((option) => ["--option", option]),
      ...(worktree ? ["--worktree", worktree] : []),
      ...(input.branch ? ["--branch", input.branch] : []),
    ];
    const result = await this.submit(config, "start", args, project, input, ctx);
    if (ctx?.taskId && result.threadId) {
      try {
        this.deps.core.addBreadcrumb({
          taskId: ctx.taskId, kind: "note", label: `Delegated to T3 Code: ${input.title ?? result.threadId}`.slice(0, 300),
          actorId: ctx.roleId ?? "owner",
          payload: { integration: "t3_code", threadId: result.threadId, link: result.link, project, status: result.status },
        });
      } catch (error) {
        this.deps.logger?.warn("could not record T3 Code task breadcrumb", { error: errorMessage(error) });
      }
    }
    return result;
  }

  async sendThread(input: z.infer<typeof sendInput>, ctx?: ToolContext) {
    const config = this.enabledConfig();
    return this.submit(config, "send", [], positional.parse(input.threadId), input, ctx);
  }

  private async submit(config: T3CodeConfig, command: "start" | "send", args: string[], target: string,
    input: { wait?: boolean; message: string }, ctx?: ToolContext) {
    const wait = input.wait ?? config.waitByDefault;
    const result = await this.execute(this.binary(config),
      ["thread", command, ...baseDirArgs(config), ...args, ...(wait ? ["--wait"] : []), "--json", target, "-"],
      { stdin: input.message, timeoutMs: wait ? config.waitTimeoutMs : COMMAND_TIMEOUT_MS, signal: ctx?.signal });
    const waiting = wait && result.exitCode === 2;
    if (!waiting) this.checkExit(`thread ${command}`, result);
    const output = result.stdout.trim();
    let body: z.infer<typeof threadOutput>;
    try {
      body = threadOutput.parse(JSON.parse(output));
    } catch (error) {
      if (!waiting) throw new Error(`t3 thread ${command} returned invalid JSON: ${errorMessage(error)}`);
      body = { detail: (output || result.stderr.trim()).slice(0, 4000) };
    }
    const threadId = body.threadId ?? (command === "send" ? target : undefined);
    let link = body.link ?? undefined;
    // The CLI's wait response carries a run result without a thread link.
    if (!link && threadId) {
      try {
        const detail = await this.showThread({ threadId, messages: 0 }, ctx);
        const parsed = showLink.safeParse(detail);
        if (parsed.success) link = parsed.data.thread.link ?? undefined;
      } catch {
        // A failed lookup must not turn a submitted message into a failed call.
      }
    }
    return {
      ...body, threadId, link,
      status: waiting ? "waiting_input" : wait ? "completed" : typeof body.status === "string" ? body.status : "queued",
    };
  }

  async showThread(input: z.infer<typeof showInput>, ctx?: ToolContext) {
    const config = this.enabledConfig();
    const result = await this.execute(this.binary(config), [
      "thread", "show", ...baseDirArgs(config),
      ...(input.messages !== undefined ? ["--messages", String(input.messages)] : []), "--json", positional.parse(input.threadId),
    ], { timeoutMs: COMMAND_TIMEOUT_MS, signal: ctx?.signal });
    this.checkExit("thread show", result);
    const output = JSON.parse(result.stdout) as unknown;
    if (result.stdout.length <= MAX_SHOW_CHARS) return output;
    const detail = z.object({ thread: z.unknown(), messages: z.array(z.unknown()), error: z.unknown() }).parse(output);
    const messages = [];
    let remaining = MAX_SHOW_CHARS;
    for (const entry of detail.messages.slice().reverse()) {
      const encoded = JSON.stringify(entry);
      if (encoded.length > remaining) {
        if (!messages.length) messages.push({ preview: encoded.slice(0, remaining) });
        break;
      }
      messages.push(entry);
      remaining -= encoded.length;
    }
    return { ...detail, messages: messages.reverse(), truncated: true };
  }

  /** Registered, enabled T3 Code MCP servers this role may call. */
  t3McpServers(role?: Pick<AgentRole, "allowedMcpServers">): T3McpServerCandidate[] {
    let servers: readonly T3McpServerCandidate[] = [];
    try {
      servers = this.deps.mcpServers?.() ?? [];
    } catch {
      return [];
    }
    return detectT3McpServers(servers, this.deps.mcpTools)
      .filter((server) => !role || roleAllowsMcpServer(role, server.id));
  }

  promptSection(role: AgentRole, thread: Thread): string | undefined {
    const config = this.getConfig();
    const mcp = this.t3McpServers(role);
    if (!config.enabled && !mcp.length) return undefined;
    const lines: (string | false | undefined)[] = ["## T3 Code delegation"];
    if (mcp.length) {
      const named = mcp.map((server) => server.name && server.name !== server.id ? `${server.id} (${server.name})` : server.id).join(", ");
      lines.push(
        `T3 Code is available through registered MCP server${mcp.length === 1 ? "" : "s"}: ${named}.`,
        `For coding, PR, merge, debugging, and repository tasks, prefer the registered T3 Code MCP server${mcp.length === 1 ? "" : "s"} (${mcp.map((s) => s.id).join(", ")}) via mcp_call: t3_project_list to find the project, t3_thread_launch to start work, t3_thread_send for follow-ups, and t3_thread_read to read results.`,
        "Helm automatically watches any t3_thread_launch or t3_thread_send run in the background and will wake this thread with the final result when it finishes—share the thread link and end your turn without polling t3_thread_wait.",
      );
      if (config.enabled) {
        lines.push("Secondary fallback only: the local t3 CLI tools (helm_t3_thread_start, helm_t3_thread_send, helm_t3_thread_show, helm_t3_thread_list) are also enabled. Use them only when no registered T3 Code MCP server covers the project; never prefer them over the T3 Code MCP server.");
      }
    } else {
      lines.push(
        "T3 Code is enabled on this pod for coding, PR, merge, debugging, and repository tasks.",
        "Prefer delegating engineering, code, PR, and git work with helm_t3_thread_start. Follow up with helm_t3_thread_send, helm_t3_thread_show, or helm_t3_thread_list.",
        "Use wait: true for short, bounded tasks such as merging main or inspecting a repo. Use wait: false for longer builds and features, and share the returned T3 Code thread link with the user.",
      );
    }
    if (config.enabled) {
      const project = this.mappedProject(config, thread.taskId);
      const discovered = this.readDiscoveredProjects(config);
      lines.push(
        project && `T3 Code project for this thread: ${project}`,
        discovered.length > 0 && `Available T3 Code projects on this pod: ${discovered.slice(0, 12).map((p) => `${p.title} (${p.workspaceRoot})`).join(", ")}`,
        config.defaultWorktree && `Default worktree: ${config.defaultWorktree}`,
        config.defaultProvider && `Default provider: ${config.defaultProvider}`,
        config.defaultModel && `Default model: ${config.defaultModel}`,
        config.delegationGuidance,
      );
    }
    return lines.filter(Boolean).join("\n");
  }
}

export function registerT3CodeTools(registry: ToolRegistry, t3: T3CodeIntegration): void {
  function register<I>(suffix: string, description: string, input: z.ZodType<I>, readOnly: boolean,
    run: (input: I, ctx: ToolContext) => Promise<unknown>) {
    const policyName = `helm.t3.${suffix}`;
    registry.register({
      name: `helm_t3_${suffix.replaceAll(".", "_")}`, policyName, title: description, description, input, readOnly,
      riskClass: readOnly ? "read" : "low_write",
      enabled: () => t3.isEnabled(),
      disabledMessage: DISABLED,
      run,
    });
  }
  register("status", "Check local T3 Code CLI and service availability.", statusInput, true, (p) => t3.status(p.refresh));
  register("thread.list", "List recent T3 Code threads in a project.", listInput, true, (p, ctx) => t3.listThreads(p, ctx));
  register("thread.show", "Read a T3 Code thread and its latest messages.", showInput, true, (p, ctx) => t3.showThread(p, ctx));
  register("thread.start", "Delegate work by starting a T3 Code thread.", startInput, false, (p, ctx) => t3.startThread(p, ctx));
  register("thread.send", "Send a follow-up message to a T3 Code thread.", sendInput, false, (p, ctx) => t3.sendThread(p, ctx));
}
