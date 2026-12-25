import type { HelmCore } from "@helm/core";
import {
  skillToolMatch,
  type Thread,
  type AgentId,
  type AgentRole,
  type RequesterType,
  type RiskClass,
  type RunId,
  type TaskId,
  type ThreadId,
} from "@helm/protocol";
import { z } from "zod";

/** Who is invoking a tool: an agent role (owner-only tools refused) or the owner (UI / MCP without a role). */
export interface ToolContext {
  /** Agent role acting (gated). Undefined = owner acting directly. */
  roleId?: AgentId;
  runId?: RunId;
  threadId?: ThreadId;
  taskId?: TaskId;
  /** The human on whose behalf the action happens. */
  requester: { type: RequesterType; id: string; name: string };
  signal?: AbortSignal;
}

export interface HelmTool<I = Record<string, unknown>> {
  /** Wire name (MCP + LLM tool name): `helm_task_create`. */
  name: string;
  title: string;
  description: string;
  input: z.ZodType<I>;
  /** Dotted action name (`helm.task.create`, `slack.post_message`), or derived from input. */
  policyName: string | ((input: I) => string);
  /** Representative action name when `policyName` is dynamic. */
  policyProbe?: string;
  /** The concrete target of a call (branch, channel, recipient), for logs and diagnostics. */
  target?: (input: I, ctx: ToolContext) => string;
  riskClass?: RiskClass | ((input: I) => RiskClass | undefined);
  readOnly?: boolean;
  /** Never callable by agents (e.g. owner-only settings). */
  ownerOnly?: boolean;
  /** Disabled tools are hidden and fail before validation. */
  enabled?: () => boolean;
  disabledMessage?: string;
  run(input: I, ctx: ToolContext): Promise<unknown>;
}

export type ToolInvocation =
  | { status: "ok"; output: unknown }
  | { status: "error"; error: string }
  | { status: "denied"; reason: string };

export class ToolInputError extends Error {}

const stripSchema = (s: Record<string, unknown>): Record<string, unknown> => {
  const { $schema, ...rest } = s;
  void $schema;
  return rest;
};

const deepFreeze = <T>(value: T): T => {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

/** Converted once per Zod schema: every agent turn lists every tool. A replaced tool brings its own schema, so it is never stale. */
const jsonSchemas = new WeakMap<z.ZodType, Readonly<Record<string, unknown>>>();

/** JSON Schema for a tool's input (what MCP `tools/list` and LLM tool definitions carry). Shared between callers, so it is frozen. */
export function toolJsonSchema(tool: Pick<HelmTool<any>, "input">): Readonly<Record<string, unknown>> {
  let schema = jsonSchemas.get(tool.input);
  if (!schema) {
    try {
      schema = stripSchema(z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>);
    } catch {
      schema = { type: "object", additionalProperties: true };
    }
    jsonSchemas.set(tool.input, deepFreeze(schema));
  }
  return schema;
}

/** Default tool scope of the built-in `browser` worker skill: browser tools plus the read-only skill reader. */
export const BROWSER_WORKER_TOOLS: readonly string[] = ["helm_browser_*", "skill_read"];

/** Tools a browser handoff worker may use by default: browser tools plus `skill_read`. */
export const browserWorkerTool = (name: string): boolean => BROWSER_WORKER_TOOLS.some((p) => skillToolMatch(p, name));

/**
 * Tool-name globs a handoff worker is limited to: its skill's `scopeTools`, or the browser scope for
 * the `browser` skill when the skill row has none (e.g. not replicated yet). `undefined` = no limit.
 */
export function workerToolScope(core: Pick<HelmCore, "skills">, handoff: Thread["handoff"]): readonly string[] | undefined {
  if (!handoff) return undefined;
  const skill = core.skills.getBySlug(handoff.skill);
  if (skill?.scopeTools) return skill.scopeTools;
  return handoff.skill === "browser" ? BROWSER_WORKER_TOOLS : undefined;
}

/**
 * One tool surface for "UI = Agent": the same definitions back the agent loop, the `/mcp` server, and
 * daemon RPC. There is no mechanical approval pause: agents follow the owner's Habits & Preferences
 * (in their system prompt) and check in plainly in chat before high-stakes actions when warranted.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, HelmTool<any>>();

  constructor(private readonly core: HelmCore) {}

  register<I>(tool: HelmTool<I>): void {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) throw new Error(`invalid tool name ${tool.name}`);
    this.tools.set(tool.name, tool as HelmTool<any>);
  }

  get(name: string): HelmTool<any> | undefined {
    return this.tools.get(name);
  }

  list(): HelmTool<any>[] {
    return [...this.tools.values()].filter((tool) => tool.enabled?.() ?? true);
  }

  policyNameOf(tool: HelmTool<any>, input: unknown): string {
    return typeof tool.policyName === "function" ? tool.policyName(input) : tool.policyName;
  }

  /**
   * Tools an agent may see: every enabled, non-owner-only tool, except `helm_handoff` inside a
   * background handoff (no nesting) and anything outside a worker skill's `scopeTools` (the browser
   * worker's lock). Authorization happens per call, not by hiding tools.
   */
  forRole(_role: AgentRole, threadId?: string): HelmTool<any>[] {
    const handoff = threadId ? this.core.getThread(threadId)?.handoff : undefined;
    const scope = workerToolScope(this.core, handoff);
    return this.list().filter((t) => {
      if (t.ownerOnly || (handoff && t.name === "helm_handoff")) return false;
      return !scope || scope.some((p) => skillToolMatch(p, t.name));
    });
  }

  /** Validate, check owner-only access (for agents), and run a tool. Never throws for tool-level failures. */
  async invoke(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolInvocation> {
    const tool = this.tools.get(name);
    if (!tool) return { status: "error", error: `unknown tool ${name}` };
    const handoff = ctx.threadId ? this.core.getThread(ctx.threadId)?.handoff : undefined;
    const scope = workerToolScope(this.core, handoff);
    if (scope && !scope.some((p) => skillToolMatch(p, name))) {
      return {
        status: "denied",
        reason: handoff?.skill === "browser" ? "This background chat can only use browser tools." : `This background chat's skill (${handoff?.skill}) does not allow ${name}.`,
      };
    }
    if (tool.enabled?.() === false) return { status: "error", error: tool.disabledMessage ?? `${name} is disabled` };
    const parsed = tool.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      return { status: "error", error: `invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}` };
    }
    const input = parsed.data;
    if (ctx.roleId && tool.ownerOnly) return { status: "denied", reason: `${name} is owner-only` };

    try {
      const output = await tool.run(input, ctx);
      return { status: "ok", output };
    } catch (e) {
      return { status: "error", error: e instanceof Error ? e.message : String(e) };
    }
  }
}
