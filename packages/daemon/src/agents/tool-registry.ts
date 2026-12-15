import type { HelmCore } from "@helm/core";
import {
  skillToolMatch,
  type Thread,
  type AgentId,
  type AgentRole,
  type ImpactTier,
  type NeedsChatConfirmation,
  type RequesterType,
  type RiskClass,
  type RunId,
  type TaskId,
  type ThreadId,
} from "@helm/protocol";
import { z } from "zod";
import { needsChatConfirmation, type AuthorizationJudge, type AuthzDecision } from "../policy/authz-judge";

export type { ImpactTier } from "@helm/protocol";

/** Who is invoking a tool. Agents pass the authorization gate; the owner (UI / MCP without a role) does not. */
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
  /** Dotted action name (`helm.task.create`, `slack.post_message`), or derived from input: the habit action key. */
  policyName: string | ((input: I) => string);
  /** Representative action name when `policyName` is dynamic (impact classification without input). */
  policyProbe?: string;
  /** The concrete target of a call (branch, channel, recipient) for habits and the judge. */
  target?: (input: I, ctx: ToolContext) => string;
  /** Overrides action key / target / impact from the input (e.g. a CLI command line). */
  action?: (input: I) => { actionKey?: string; target?: string; impactTier?: ImpactTier };
  riskClass?: RiskClass | ((input: I) => RiskClass | undefined);
  readOnly?: boolean;
  /**
   * Internal impact classification for Helm's own gates (authorization judge, habit learner). Never sent
   * to models: it is not part of the tool's schema or description. Defaults via `impactTierFor`.
   */
  impactTier?: ImpactTier;
  /** Never callable by agents (e.g. owner-only settings). */
  ownerOnly?: boolean;
  /** Disabled tools are hidden and fail before validation or authorization. */
  enabled?: () => boolean;
  disabledMessage?: string;
  run(input: I, ctx: ToolContext): Promise<unknown>;
}

const DESTRUCTIVE_NAME = /(?:^|[_.])(delete|remove|purge|wipe|drop|destroy|erase|revoke|uninstall|reset|force_push|kill)(?:$|[_.])/i;
const EXTERNAL_NAME = /(?:^|[_.])(send|post|reply|email|publish|share|tweet|dm|message|notify|invite|merge|deploy|comment|react)(?:$|[_.])/i;

/**
 * A tool's impact tier: its explicit `impactTier`, else derived from `readOnly` / `riskClass` (evaluated
 * on `input` when the risk class depends on it) and, for writes, its wire / policy name.
 *
 * - read-only (or `read` risk) → `normal`
 * - `payments_auth_secrets`, or a delete / remove / purge-style name → `high_destructive`
 * - `external_comms` / `code_merge`, or a send / post / publish-style policy name outside `helm.*` → `high_external`
 * - every other write → `normal`
 */
export function impactTierFor(tool: Pick<HelmTool<any>, "name" | "policyName" | "policyProbe" | "riskClass" | "readOnly" | "impactTier">, input?: unknown): ImpactTier {
  if (tool.impactTier) return tool.impactTier;
  if (tool.readOnly) return "normal";
  let risk: RiskClass | undefined;
  try {
    risk = typeof tool.riskClass === "function" ? (input === undefined ? undefined : tool.riskClass(input)) : tool.riskClass;
  } catch {
    risk = undefined;
  }
  if (risk === "read") return "normal";
  if (risk === "payments_auth_secrets") return "high_destructive";
  let policy = tool.policyProbe ?? "";
  try {
    policy = typeof tool.policyName === "string" ? tool.policyName : input === undefined ? policy : tool.policyName(input);
  } catch {
    // keep the probe
  }
  const names = [tool.name, policy].filter(Boolean);
  if (names.some((n) => DESTRUCTIVE_NAME.test(n))) return "high_destructive";
  if (risk === "external_comms" || risk === "code_merge") return "high_external";
  // Sends inside Helm (thread messages, task results) stay `normal`; only integration namespaces leave the pod.
  if (policy && !/^helm[._]/.test(policy) && EXTERNAL_NAME.test(policy)) return "high_external";
  return "normal";
}

/** Habit action key for a policy name: dotted, lowercase (`Slack.Post_Message` → `slack.post_message`). */
export function actionKeyOf(policyName: string): string {
  return policyName.toLowerCase().replace(/[^a-z0-9_.*-]+/g, "_").replace(/\.{2,}/g, ".").replace(/^\.|\.$/g, "") || "tool";
}

export type ToolInvocation =
  | { status: "ok"; output: unknown; authz?: Pick<AuthzDecision, "verdict" | "source" | "reason" | "habitId"> }
  | { status: "error"; error: string }
  | { status: "denied"; reason: string }
  /** High-impact call not authorized yet: the agent asks the user plainly in chat, then retries. */
  | { status: "needs_confirmation"; confirmation: NeedsChatConfirmation };

export class ToolInputError extends Error {}

const stripSchema = (s: Record<string, unknown>): Record<string, unknown> => {
  const { $schema, ...rest } = s;
  void $schema;
  return rest;
};

/** JSON Schema for a tool's input (what MCP `tools/list` and LLM tool definitions carry). */
export function toolJsonSchema(tool: HelmTool<any>): Record<string, unknown> {
  try {
    return stripSchema(z.toJSONSchema(tool.input, { io: "input", unrepresentable: "any" }) as Record<string, unknown>);
  } catch {
    return { type: "object", additionalProperties: true };
  }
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
 * daemon RPC. Agent calls pass the impact-tier authorization gate (`AuthorizationJudge`): `normal`
 * calls run immediately; high-impact calls run on a matching habit or an explicit go-ahead in chat,
 * and otherwise return `needs_confirmation` so the agent asks the user plainly in chat.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, HelmTool<any>>();

  constructor(
    private readonly core: HelmCore,
    /** High-impact authorization gate (habits + judge). Absent = every call runs (tests / owner-only pods). */
    private readonly authz?: AuthorizationJudge,
  ) {}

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

  /** Validate, authorize (for agents), and run a tool. Never throws for tool-level failures. */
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
    let authz: Extract<ToolInvocation, { status: "ok" }>["authz"];

    if (ctx.roleId) {
      if (tool.ownerOnly) return { status: "denied", reason: `${name} is owner-only` };
      if (this.authz) {
        const override = tool.action?.(input) ?? {};
        const impactTier = override.impactTier ?? impactTierFor(tool, input);
        if (impactTier !== "normal") {
          const actionKey = override.actionKey ?? actionKeyOf(this.policyNameOf(tool, input));
          const target = override.target ?? tool.target?.(input, ctx) ?? "";
          const riskClass = tool.action ? undefined : typeof tool.riskClass === "function" ? tool.riskClass(input) : tool.riskClass;
          const request = {
            toolName: name,
            actionKey,
            target,
            impactTier,
            args: (input && typeof input === "object" ? input : { value: input }) as Record<string, unknown>,
            summary: `${tool.title}${target ? ` → ${target}` : ""}`,
            roleId: ctx.roleId,
            requesterName: ctx.requester.name || ctx.requester.id,
            ...(riskClass ? { riskClass } : {}),
            ...(ctx.runId ? { runId: ctx.runId } : {}),
            ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
          };
          const d = await this.authz.authorize(request, ctx.signal);
          if (d.verdict === "deny") return { status: "denied", reason: d.reason };
          if (d.verdict === "needs_confirmation") return { status: "needs_confirmation", confirmation: needsChatConfirmation(request, d.reason) };
          authz = { verdict: d.verdict, source: d.source, reason: d.reason, ...(d.habitId ? { habitId: d.habitId } : {}) };
        }
      }
    }

    try {
      const output = await tool.run(input, ctx);
      return { status: "ok", output, ...(authz ? { authz } : {}) };
    } catch (e) {
      return { status: "error", error: e instanceof Error ? e.message : String(e) };
    }
  }
}
