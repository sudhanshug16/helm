import type { HelmDaemon } from "../../../packages/daemon/src/server";

/** A mock MCP server. `call` returns any JSON value (sent as structured + text content) or throws to answer `isError`. */
export interface MockMcp {
  id: string;
  tools: { name: string; description: string; inputSchema: Record<string, unknown>; annotations?: Record<string, unknown> }[];
  call(tool: string, args: any, world: World): unknown;
  /** Reject unknown / missing / mistyped arguments the way the real server does. Default true. */
  strict?: boolean;
}

/** A fake command on the agent's PATH (`gh`, ...). */
type CliResult = { stdout?: string; stderr?: string; code?: number };
export type MockCli = (args: string[], world: World, stdin: string) => CliResult | Promise<CliResult>;

export interface ExternalCall {
  kind: "mcp" | "cli" | "slack";
  /** `server.tool`, command name, or Slack API method. */
  name: string;
  args: any;
  ok: boolean;
  result?: unknown;
  at: number;
}

/** Everything outside Helm that a case fakes, plus a log of every call that reached it. */
export interface World {
  calls: ExternalCall[];
  /** Free-form case state shared by the mocks. */
  state: Record<string, any>;
}

export interface ToolUse {
  /** Helm / Claude tool name, without the `mcp__helm__` prefix. */
  name: string;
  input: any;
  status: string;
  output?: unknown;
  error?: string;
}

export interface Trace {
  tools: ToolUse[];
  /** Text of the agent's last message. */
  final: string;
  /** Every agent message in the thread, oldest first. */
  replies: string[];
  world: World;
  run: { status: string; error?: string; costUsd: number; outputTokens: number; durationMs: number };
  /** The exact stable + volatile prompt Helm sent (debugging / artifacts). */
  prompt: { stable: string; volatile: string };
}

export interface Check {
  name: string;
  pass: boolean;
  detail?: string;
}

export interface SeedContext {
  daemon: HelmDaemon;
  core: HelmDaemon["core"];
  roleId: string;
  world: World;
}

export interface Seeded {
  /** Thread the owner writes in. */
  threadId: string;
  /** Owner messages, sent one at a time after the previous run finished. */
  messages: string[];
  /** Runs after the messages: post something from outside (a T3 result, a finished worker). The trial then waits until Helm is idle. */
  act?: () => void | Promise<void>;
}

/** Ask a second model a yes/no question about the trace (for claims a regex cannot judge). */
export type Judge = (question: string, evidence: string) => Promise<{ yes: boolean; why: string }>;

export interface EvalCase {
  id: string;
  /** Failure class from the history this reproduces. */
  failure: string;
  /** How often it was seen, and where (no private content). */
  evidence: string;
  /** `core` = a failure being fixed; `guard` = behaviour a fix must not break. */
  kind?: "core" | "guard";
  mcp?: MockMcp[];
  cli?: Record<string, MockCli>;
  /** Default: the owner's snapshot in `owner/`. */
  skills?: "owner" | "builtin";
  habits?: "owner" | "none";
  timeoutMs?: number;
  /**
   * A coding agent working on Helm itself instead of the Helm agent: plain Claude Code in a checkout, with
   * AGENTS.md and the repo skills taken from the tree under test. `seed` then only prepares `/home/owner/repo`.
   */
  repo?: { commit: string; prompt: string; maxTurns?: number };
  seed(ctx: SeedContext): Promise<Seeded> | Seeded;
  check(trace: Trace, ctx: SeedContext & Seeded, judge: Judge): Promise<Check[]> | Check[];
}

export const defineCase = (c: EvalCase): EvalCase => c;
