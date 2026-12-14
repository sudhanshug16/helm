import type { HelmCore } from "@helm/core";
import {
  globMatch,
  type AgentId,
  type AgentRole,
  type DecisionRequest,
  type RequesterType,
  type RiskClass,
  type RunId,
  type TaskId,
  type ThreadId,
} from "@helm/protocol";
import { z } from "zod";
import type { DecisionModelGate } from "../policy/decision-model";

/** Who is invoking a tool. Agents are always policy-gated; the owner (UI / MCP without a role) is not. */
export interface ToolContext {
  /** Agent role acting (gated). Undefined = owner acting directly. */
  roleId?: AgentId;
  runId?: RunId;
  threadId?: ThreadId;
  taskId?: TaskId;
  /** The human on whose behalf the action happens (drives allowance requester matching). */
  requester: { type: RequesterType; id: string; name: string };
  signal?: AbortSignal;
}

export interface HelmTool<I = Record<string, unknown>> {
  /** Wire name (MCP + LLM tool name): `helm_task_create`. */
  name: string;
  title: string;
  description: string;
  input: z.ZodType<I>;
  /** Policy tool name (role `allowedTools` / rules glob over it): `helm.task.create`, or derived from input. */
  policyName: string | ((input: I) => string);
  /** Representative policy name for visibility checks when `policyName` is dynamic. */
  policyProbe?: string;
  /** Alternate namespace for roles that lack the primary tool permission. */
  policyAlias?: (primary: string) => string;
  target?: (input: I, ctx: ToolContext) => string;
  riskClass?: RiskClass | ((input: I) => RiskClass | undefined);
  readOnly?: boolean;
  /** Never callable by agents (e.g. resolving decisions). */
  ownerOnly?: boolean;
  /** Disabled tools are hidden and fail before validation or policy evaluation. */
  enabled?: () => boolean;
  disabledMessage?: string;
  /** Custom visibility for a role (defaults to allowedTools glob over policyProbe/policyName). */
  visibleTo?: (role: AgentRole) => boolean;
  run(input: I, ctx: ToolContext): Promise<unknown>;
}

export type ToolInvocation =
  | { status: "ok"; output: unknown; policy?: { verdict: string; reason: string; allowanceId?: string; decisionId?: string } }
  | { status: "error"; error: string }
  | { status: "denied"; reason: string; deferred?: boolean }
  | { status: "needs_approval"; decision: DecisionRequest; reason: string };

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

const preview = (v: unknown, max = 4000): Record<string, unknown> => {
  const text = JSON.stringify(v ?? {});
  if (text.length <= max) return (v && typeof v === "object" ? v : { value: v }) as Record<string, unknown>;
  return { truncated: text.slice(0, max) };
};

/**
 * One tool surface for "UI = Agent": the same definitions back the agent
 * loop, the `/mcp` server, and daemon RPC. Every agent invocation passes the
 * code-enforced policy gate (`core.evaluateToolCall`) before execution;
 * `needs_approval` opens a typed decision in the Decision Inbox.
 */
/** Tools a browser handoff worker may use: browser tools plus the read-only on-demand guide reader. */
export const browserWorkerTool = (name: string): boolean => name.startsWith("helm_browser_") || name === "helm_memory_block_read";

export class ToolRegistry {
  private readonly tools = new Map<string, HelmTool<any>>();

  constructor(
    private readonly core: HelmCore,
    /** Pod approval mode (open / decision model / manual Inbox) applied after the role policy. */
    private readonly decisionGate?: DecisionModelGate,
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

  /** Tools a role may see (its `allowedTools` globs over the tool's policy name). */
  forRole(role: AgentRole, threadId?: string): HelmTool<any>[] {
    const handoff = threadId ? this.core.getThread(threadId)?.handoff : undefined;
    return this.list().filter((t) => {
      if (t.ownerOnly || (handoff && t.name === "helm_handoff")) return false;
      if (handoff?.skill === "browser" && !browserWorkerTool(t.name)) return false;
      if (t.visibleTo) return t.visibleTo(role);
      const probe = t.policyProbe ?? (typeof t.policyName === "string" ? t.policyName : undefined);
      if (!probe) return false;
      const policyName = this.rolePolicyName(t, role, probe);
      return role.allowedTools.some((p) => globMatch(p, policyName));
    });
  }

  private rolePolicyName(tool: HelmTool<any>, role: AgentRole, primary: string): string {
    if (!tool.policyAlias || role.allowedTools.some((pattern) => globMatch(pattern, primary))) return primary;
    const alias = tool.policyAlias(primary);
    // Keep explicit rules for the primary name authoritative.
    return role.policyProfile.rules.some(({ toolPattern }) => globMatch(toolPattern, primary) && !globMatch(toolPattern, alias))
      ? primary : alias;
  }

  /** Validate, gate (for agents), and run a tool. Never throws for tool-level failures. */
  async invoke(name: string, rawInput: unknown, ctx: ToolContext): Promise<ToolInvocation> {
    const tool = this.tools.get(name);
    if (!tool) return { status: "error", error: `unknown tool ${name}` };
    if (ctx.threadId && this.core.getThread(ctx.threadId)?.handoff?.skill === "browser" && !browserWorkerTool(name)) {
      return { status: "denied", reason: "This background chat can only use browser tools." };
    }
    if (tool.enabled?.() === false) return { status: "error", error: tool.disabledMessage ?? `${name} is disabled` };
    const parsed = tool.input.safeParse(rawInput ?? {});
    if (!parsed.success) {
      return { status: "error", error: `invalid input for ${name}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"} ${i.message}`).join("; ")}` };
    }
    const input = parsed.data;
    let policy: Extract<ToolInvocation, { status: "ok" }>["policy"];

    if (ctx.roleId) {
      if (tool.ownerOnly) return { status: "denied", reason: `${name} is owner-only` };
      const role = this.core.getRole(ctx.roleId);
      const primary = this.policyNameOf(tool, input);
      const policyName = role ? this.rolePolicyName(tool, role, primary) : primary;
      const target = tool.target?.(input, ctx) ?? "";
      const riskClass = typeof tool.riskClass === "function" ? tool.riskClass(input) : tool.riskClass;
      const args = (input && typeof input === "object" ? input : { value: input }) as Record<string, unknown>;
      const evaluation = this.core.evaluateToolCall({
        roleId: ctx.roleId,
        runId: ctx.runId,
        threadId: ctx.threadId,
        requesterType: ctx.requester.type,
        requesterId: ctx.requester.id,
        tool: policyName,
        target,
        args,
        ...(riskClass ? { riskClass } : {}),
      });
      if (evaluation.verdict === "deny") {
        return { status: "denied", reason: evaluation.reason, ...(evaluation.deferred ? { deferred: true } : {}) };
      }
      let verdict: "allow" | "needs_approval" = evaluation.verdict;
      let reason = evaluation.reason;
      if (this.decisionGate) {
        const granted = !!(evaluation.allowanceId || evaluation.decisionId)
          || (evaluation.verdict === "allow" && this.ownerApprovedInRun(ctx, evaluation.actionDigest));
        const gate = await this.decisionGate.evaluate({
          roleName: role?.name ?? String(ctx.roleId),
          tool: policyName,
          target,
          args,
          riskClass: evaluation.riskClass,
          baseVerdict: evaluation.verdict,
          reason: evaluation.reason,
          granted,
          requesterType: ctx.requester.type,
          requesterName: ctx.requester.name || ctx.requester.id,
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
        });
        if (gate.action === "deny") return { status: "denied", reason: gate.reason };
        verdict = gate.action === "ask_owner" ? "needs_approval" : "allow";
        reason = gate.reason;
      }
      if (verdict === "needs_approval") {
        const { decision } = this.core.requestDecision({
          roleId: ctx.roleId,
          requesterType: ctx.requester.type,
          requesterName: ctx.requester.name || ctx.requester.id,
          actionTool: policyName,
          actionTarget: target,
          args,
          riskClass: evaluation.riskClass,
          summary: `${role?.name ?? "Agent"} wants to run ${policyName}${target ? ` on ${target}` : ""} for ${ctx.requester.name || ctx.requester.id}`.slice(0, 300),
          previewPayload: { tool: name, input: preview(input), reason },
          ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
          ...(ctx.threadId ? { threadId: ctx.threadId } : {}),
          ...(ctx.runId ? { runId: ctx.runId } : {}),
        });
        return { status: "needs_approval", decision, reason };
      }
      policy = {
        verdict,
        reason,
        ...(evaluation.allowanceId ? { allowanceId: evaluation.allowanceId } : {}),
        ...(evaluation.decisionId ? { decisionId: evaluation.decisionId } : {}),
      };
    }

    try {
      const output = await tool.run(input, ctx);
      return { status: "ok", output, ...(policy ? { policy } : {}) };
    } catch (e) {
      return { status: "error", error: e instanceof Error ? e.message : String(e) };
    }
  }

  /**
   * The owner approved this exact action for this run in the Inbox (a decision-model
   * `manual` fallback on a call the role policy already allows): don't re-judge the retry.
   */
  private ownerApprovedInRun(ctx: ToolContext, actionDigest: string): boolean {
    if (!ctx.runId) return false;
    const latest = this.core.decisions.latestForRun(ctx.runId);
    return !!latest && latest.actionDigest === actionDigest && (latest.status === "approved_once" || latest.status === "approved_allowance");
  }
}
