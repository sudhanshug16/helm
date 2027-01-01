import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { writePrivateJson } from "../config";
import { killTrees, OWN_GROUP } from "../continuity/processes";
import { buildChildPath, childEnv } from "../util/child-path";
import { killBeforeHelmd } from "../util/oom";

/** `which` over the enriched PATH, so Homebrew/user-installed CLIs resolve under a GUI/launchd daemon. */
const which = (name: string): string | undefined => Bun.which(name, { PATH: buildChildPath(process.env.PATH) }) ?? undefined;

/** Well-known CLIs probed on PATH. Helm drives SaaS through their official CLIs instead of hand-rolled integrations. */
export const KNOWN_CLIS: Record<string, string> = {
  gh: "GitHub CLI (PRs, issues, checks, releases)",
  git: "Git version control",
  bun: "Bun runtime / package manager",
  node: "Node.js runtime",
  npm: "npm package manager",
  pnpm: "pnpm package manager",
  kubectl: "Kubernetes control",
  helm: "Kubernetes Helm charts",
  docker: "Docker containers",
  stripe: "Stripe CLI",
  aws: "AWS CLI",
  gcloud: "Google Cloud CLI",
  az: "Azure CLI",
  terraform: "Terraform",
  flyctl: "Fly.io",
  vercel: "Vercel",
  wrangler: "Cloudflare Workers",
  supabase: "Supabase",
  psql: "PostgreSQL client",
  sqlite3: "SQLite shell",
  jq: "JSON processor",
  curl: "HTTP client",
  linear: "Linear CLI",
  tailscale: "Tailscale",
  codex: "OpenAI Codex CLI",
  claude: "Claude Code CLI",
};

export interface CliInfo {
  name: string;
  path: string;
  description: string;
  custom: boolean;
}

export interface CliRunResult {
  cli: string;
  args: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
}

interface CustomCli {
  name: string;
  path?: string;
  description: string;
}

const MAX_OUTPUT = 64 * 1024;
const TIMEOUT_STEP_MS = 250;
const NAME = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

/**
 * Discovers installed CLIs (known list + user-registered) and runs them with an
 * argv array — never through a shell — under a timeout and output cap. Policy
 * gating happens in the caller (agent runtime / MCP server).
 */
export class CliRunner {
  private custom = new Map<string, CustomCli>();

  /** `mayInstall`: agents may install programs on this computer, as they may in a Cloud Pod. */
  constructor(private readonly file?: string, private readonly mayInstall = false) {
    if (file && existsSync(file)) {
      try {
        for (const c of JSON.parse(readFileSync(file, "utf8")) as CustomCli[]) if (NAME.test(c.name)) this.custom.set(c.name, c);
      } catch {
        // ignore
      }
    }
  }

  private persist(): void {
    if (!this.file) return;
    writePrivateJson(this.file, [...this.custom.values()]);
  }

  register(input: { name: string; path?: string; description?: string }): CliInfo {
    if (!NAME.test(input.name)) throw new Error("invalid CLI name");
    if (input.path && !isAbsolute(input.path)) throw new Error("custom CLI path must be absolute");
    const c: CustomCli = { name: input.name, path: input.path, description: input.description ?? "" };
    const path = this.resolvePath(c);
    if (!path) throw new Error(`CLI ${input.name} not found${input.path ? ` at ${input.path}` : " on PATH"}`);
    this.custom.set(c.name, c);
    this.persist();
    return { name: c.name, path, description: c.description, custom: true };
  }

  private resolvePath(c: { name: string; path?: string }): string | undefined {
    if (c.path) return existsSync(c.path) ? c.path : undefined;
    return which(c.name);
  }

  discover(): CliInfo[] {
    const out: CliInfo[] = [];
    for (const [name, description] of Object.entries(KNOWN_CLIS)) {
      if (this.custom.has(name)) continue;
      const path = which(name);
      if (path) out.push({ name, path, description, custom: false });
    }
    for (const c of this.custom.values()) {
      const path = this.resolvePath(c);
      if (path) out.push({ name: c.name, path, description: c.description, custom: true });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  private missing?: { at: number; names: string[] };

  /**
   * Well-known CLIs that are neither on PATH nor registered. Cached for a minute: it stats every PATH entry
   * and runs on every prompt. Says nothing about other tools (`sentry`, `rg`, …), which may well exist.
   */
  missingKnown(): string[] {
    if (!this.missing || Date.now() - this.missing.at > 60_000) {
      const have = new Set(this.discover().map((c) => c.name));
      this.missing = { at: Date.now(), names: Object.keys(KNOWN_CLIS).filter((name) => !have.has(name)) };
    }
    return this.missing.names;
  }

  resolve(name: string): CliInfo | undefined {
    const c = this.custom.get(name);
    if (c) {
      const path = this.resolvePath(c);
      return path ? { name, path, description: c.description, custom: true } : undefined;
    }
    if (!(name in KNOWN_CLIS)) return undefined;
    const path = which(name);
    return path ? { name, path, description: KNOWN_CLIS[name] ?? "", custom: false } : undefined;
  }

  private readonly running = new Map<number, string | undefined>();
  /** An agent's run is held still, and with it what it started: that takes none of its time. */
  held: (runId: string) => boolean = () => false;

  /** Processes started by `run` that are still going, each with the agent's run that it works for. */
  processes(): { pid: number; runId?: string }[] {
    return [...this.running].map(([pid, runId]) => ({ pid, ...(runId && { runId }) }));
  }

  /** `runId`: the agent's run that asked for it, if one did. `signal`: that run was stopped or went on elsewhere. */
  async run(input: { cli: string; args?: string[]; cwd?: string; stdin?: string; timeoutMs?: number }, { runId, signal }: { runId?: string; signal?: AbortSignal } = {}): Promise<CliRunResult> {
    const info = this.resolve(input.cli);
    if (!info && which(input.cli)) throw new Error(`CLI ${input.cli} is on this pod but not registered with Helm: run it in your shell instead, or ask the owner to register it.`);
    if (!info) {
      const installed = this.discover().map((c) => c.name).join(", ") || "none";
      throw new Error(`CLI ${input.cli} is not installed on this pod, so it is not in the shell either. Installed: ${installed}. ${this.mayInstall ? "Install it if the job needs it, and run it in your shell" : "Use a registered MCP server instead, or tell the owner what is missing"}.`);
    }
    const args = input.args ?? [];
    const started = performance.now();
    const proc = Bun.spawn([info.path, ...args], {
      cwd: input.cwd,
      stdin: input.stdin !== undefined ? new TextEncoder().encode(input.stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnv({ ...process.env, NO_COLOR: "1", GH_PROMPT_DISABLED: "1", GIT_TERMINAL_PROMPT: "0" }, info.path),
      ...OWN_GROUP,
    });
    killBeforeHelmd(proc.pid);
    this.running.set(proc.pid, runId);
    const kill = () => killTrees([proc.pid]);
    signal?.addEventListener("abort", kill, { once: true });
    if (signal?.aborted) kill();
    let timedOut = false;
    let left = Math.min(Math.max(input.timeoutMs ?? 60_000, 1000), 10 * 60_000);
    const timer = setInterval(() => {
      if (runId && this.held(runId)) return;
      left -= TIMEOUT_STEP_MS;
      if (left > 0) return;
      clearInterval(timer);
      timedOut = true;
      proc.kill();
    }, TIMEOUT_STEP_MS);
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
    ]);
    const exitCode = await proc.exited;
    this.running.delete(proc.pid);
    signal?.removeEventListener("abort", kill);
    clearInterval(timer);
    const truncated = stdout.length > MAX_OUTPUT || stderr.length > MAX_OUTPUT;
    return {
      cli: info.name,
      args,
      exitCode: timedOut ? null : exitCode,
      stdout: stdout.slice(0, MAX_OUTPUT),
      stderr: stderr.slice(0, MAX_OUTPUT),
      timedOut,
      truncated,
      durationMs: Math.round(performance.now() - started),
    };
  }
}
