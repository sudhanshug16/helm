import {
  parseRpcParams,
  RpcMethods,
  type RpcHandlers,
  type RpcMethod,
  type RpcOutput,
  type RpcResponse,
} from "@helm/protocol";
import type { HelmCore } from "./core";
import { HelmError, notFound } from "./util/errors";

/** Context passed by transports: who is calling. */
export interface RpcContext {
  /** Actor id recorded on breadcrumbs / decisions (owner id, team member id, or agent role id). */
  actorId?: string;
  actorType?: "owner" | "team_member" | "agent";
  actorName?: string;
}

/**
 * The protocol's `RpcHandlers` implemented over `HelmCore`. Transports (HTTP,
 * WebSocket, MCP / agent tools) dispatch through `dispatchRpc`, so the UI and
 * agents share one surface.
 */
export function createRpcHandlers(core: HelmCore): RpcHandlers<RpcContext> {
  const actor = (ctx: RpcContext) => ctx?.actorId ?? "owner";
  return {
    "system.health": async () => core.health(),

    "tasks.list": async (p) => {
      return core.listTasks({
        status: p.status,
        domain: p.domain,
        roleId: p.roleId,
        query: p.query,
        limit: p.limit,
        cursor: p.cursor,
      });
    },
    "tasks.get": async (p) => core.getTask(p),
    "tasks.create": async (p, ctx) => ({ task: core.createTask(p, { actor: actor(ctx) }) }),
    "tasks.update": async (p, ctx) => ({ task: core.updateTask(p.id, p.patch, actor(ctx)) }),
    "tasks.comment": async (p, ctx) => core.commentOnTask(p.id, p.text, actor(ctx)),

    "threads.list": async (p) => core.listThreads(p),
    "threads.create": async (p) => ({ thread: core.createThread(p) }),
    "threads.messages": async (p) => core.listThreadMessages(p.threadId, { limit: p.limit, cursor: p.cursor }),
    "threads.message": async (p) => {
      const message = core.threads.getMessage(p.messageId, p);
      if (!message) throw notFound("message", p.messageId);
      return { message };
    },
    "threads.send": async (p, ctx) =>
      core.sendToThread(p.threadId, {
        content: p.content,
        attachments: p.attachments,
        authorType: ctx?.actorType ?? "owner",
        authorId: actor(ctx),
        authorName: ctx?.actorName ?? "",
        wake: p.wake,
        targetPodId: p.targetPodId,
      }),
    "threads.markRead": async (p) => {
      core.markThreadRead(p.threadId);
      return { ok: true as const };
    },
    "threads.archive": async (p) => {
      core.archiveThread(p.threadId);
      return { ok: true as const };
    },

    "agents.list": async () => ({ roles: core.listRoles() }),
    "agents.upsert": async (p) => core.upsertRole(p),
    "agents.delete": async (p) => ({ deleted: core.deleteRole(p.id) }),
    "runs.list": async (p) => core.listRuns(p),
    "runs.cancel": async (p) => ({ run: core.cancelRun(p.runId) }),

    "decisions.list": async (p) => core.listDecisions(p),
    "decisions.resolve": async (p, ctx) => core.resolveDecision(p.id, p.resolution, actor(ctx)),
    "allowances.list": async (p) => core.listAllowances(p),
    "allowances.revoke": async (p) => core.revokeAllowance(p.id),
    "quietTime.get": async () => ({ config: core.getQuietTime() }),
    "quietTime.set": async (p) => ({ config: core.setQuietTime(p.config) }),

    "memory.search": async (p) => core.memory.searchMemory(p),
    "memory.facts.history": async (p) => core.memory.getFactHistory(p),
    "memory.blocks.list": async (p) => core.memory.listWorkingBlocks(p),
    "memory.blocks.update": async (p, ctx) => core.memory.updateWorkingBlock({ ...p, updatedBy: actor(ctx) }),
    "memory.proposals.list": async (p) => core.memory.listBoundaryProposals(p),
    "memory.proposals.resolve": async (p, ctx) => ({
      proposal: core.memory.resolveBoundaryProposal({ id: p.id, approve: p.approve, resolvedBy: actor(ctx) }).proposal,
    }),

    "events.list": async (p) => core.listEvents(p),
    "routing.rules.list": async () => core.listRoutingRules(),
    "routing.rules.upsert": async (p) => core.upsertRoutingRule(p),
    "routing.rules.delete": async (p) => {
      core.deleteRoutingRule(p.id);
      return { ok: true as const };
    },
    "connectors.list": async () => core.listConnectors(),
    "connectors.upsert": async (p) => core.upsertConnector(p),

    "connectors.delete": async (p) => {
      core.deleteConnector(p.id);
      return { ok: true as const };
    },

    "mesh.pods.list": async () => core.listPods(),
  };
}

/**
 * Validate params, run the handler, validate the result, and wrap it as an
 * `RpcResponse`. Errors map to protocol error codes.
 */
export async function dispatchRpc(
  handlers: RpcHandlers<RpcContext>,
  request: { id: string; method: string; params?: unknown },
  ctx: RpcContext = {},
): Promise<RpcResponse> {
  if (!Object.prototype.hasOwnProperty.call(RpcMethods, request.method)) {
    return { id: request.id, ok: false, error: { code: "not_found", message: `unknown method ${request.method}` } };
  }
  const method = request.method as RpcMethod;
  try {
    const params = parseRpcParams(method, request.params);
    const handler = handlers[method] as (p: unknown, c: RpcContext) => Promise<RpcOutput<typeof method>>;
    const result = RpcMethods[method].output.parse(await handler(params, ctx));
    return { id: request.id, ok: true, result };
  } catch (e) {
    if (e instanceof HelmError) return { id: request.id, ok: false, error: { code: e.code, message: e.message, data: e.data } };
    if ((e as { name?: string })?.name === "ZodError") {
      return { id: request.id, ok: false, error: { code: "bad_request", message: (e as Error).message } };
    }
    return { id: request.id, ok: false, error: { code: "internal", message: (e as Error)?.message ?? String(e) } };
  }
}
