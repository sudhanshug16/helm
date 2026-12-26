import {
  parseRpcParams,
  previewToolCall,
  RpcMethods,
  toolRowBudget,
  toolValueBudget,
  type RpcHandlers,
  type RpcMethod,
  type RpcOutput,
  type RpcResponse,
  type ThreadMessage,
  type ToolCall,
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

const mapToolCalls = (message: ThreadMessage, change: (call: ToolCall) => ToolCall): ThreadMessage =>
  ({ ...message, toolCalls: message.toolCalls.map(change) });

/**
 * The protocol's `RpcHandlers` implemented over `HelmCore`. Transports (HTTP,
 * WebSocket, MCP / agent tools) dispatch through `dispatchRpc`, so the UI and
 * agents share one surface.
 */
export function createRpcHandlers(core: HelmCore): RpcHandlers<RpcContext> {
  const actor = (ctx: RpcContext) => ctx?.actorId ?? "owner";
  return {
    "system.health": async () => core.health(),

    "skills.list": async (p) => ({ skills: core.skills.list(p) }),
    "skills.get": async (p) => ({ skill: core.skills.require("id" in p ? p.id : p.slug) }),
    "skills.upsert": async (p) => ({ skill: core.skills.upsert(p) }),
    "skills.archive": async (p) => ({ skill: core.skills.archive(p.id, p.archived) }),
    "habits.list": async (p) => ({ habits: core.habits.list(p) }),
    "habits.upsert": async (p) => ({ habit: core.habits.upsert(p) }),
    "habits.setStance": async (p) => ({ habit: core.habits.setStance(p.id, p.stance) }),
    "habits.delete": async (p) => {
      core.habits.delete(p.id);
      return { ok: true as const };
    },
    "projects.list": async (p) => ({ projects: core.listProjects(p) }),
    "projects.create": async (p) => ({ project: core.createProject(p) }),
    "projects.update": async (p) => ({ project: core.updateProject(p) }),
    "projects.archive": async (p) => ({ project: core.archiveProject(p.id, p.archived) }),
    "projects.thread": async (p) => ({ thread: core.ensureProjectThread(p.projectId) }),

    "tasks.list": async (p) => {
      return core.listTasks({
        status: p.status,
        domain: p.domain,
        projectId: p.projectId,
        roleId: p.roleId,
        query: p.query,
        limit: p.limit,
        cursor: p.cursor,
      });
    },
    "tasks.get": async (p) => core.getTask(p),
    "tasks.create": async (p, ctx) => ({ task: core.createTask(p, { id: p.id, actor: actor(ctx) }) }),
    "tasks.update": async (p, ctx) => ({ task: core.updateTask(p.id, p.patch, actor(ctx)) }),
    "tasks.comment": async (p, ctx) => core.commentOnTask(p.id, p.text, actor(ctx)),

    "threads.list": async (p) => core.listThreads(p),
    "threads.get": async (p) => {
      const thread = core.getThread(p.threadId);
      // Hidden like in `threads.list` and `threads.search`.
      if (!thread || thread.kind === "system_internal") throw notFound("thread", p.threadId);
      return { thread };
    },
    "threads.create": async (p) => ({ thread: core.createThread(p) }),
    "threads.messages": async (p) => {
      const page = core.listThreadMessages(p.threadId, { limit: p.limit, cursor: p.cursor });
      const { toolPreviewChars: chars, toolBudgetChars: budget, toolRowBudgetChars: rowBudget } = p;
      if (chars === undefined && budget === undefined && rowBudget === undefined) return page;
      const fit = rowBudget !== undefined ? toolRowBudget(rowBudget) : budget !== undefined ? toolValueBudget(budget) : undefined;
      const trim = (call: ToolCall) => {
        const short = chars === undefined ? call : previewToolCall(call, chars);
        return fit ? fit(short) : short;
      };
      return { ...page, items: page.items.map((m) => mapToolCalls(m, trim)) };
    },
    "threads.message": async (p) => {
      const found = core.threads.getMessage(p.messageId, p);
      if (!found) throw notFound("message", p.messageId);
      const message = p.toolCallId === undefined ? found : { ...found, toolCalls: found.toolCalls.filter((call) => call.id === p.toolCallId) };
      const chars = p.toolPreviewChars;
      return { message: chars === undefined ? message : mapToolCalls(message, (call) => previewToolCall(call, chars)) };
    },
    "threads.send": async (p, ctx) =>
      core.sendToThread(p.threadId, {
        ...(p.messageId && { id: p.messageId }),
        content: p.content,
        attachments: p.attachments,
        authorType: ctx?.actorType ?? "owner",
        authorId: actor(ctx),
        authorName: ctx?.actorName ?? "",
        wake: p.wake,
        targetPodId: p.targetPodId,
        ...(p.delivery ? { delivery: p.delivery } : {}),
      }),
    "threads.search": async (p) => core.searchThreads(p),
    "threads.markRead": async (p) => {
      core.markThreadRead(p.threadId);
      return { ok: true as const };
    },
    "threads.archive": async (p) => {
      core.archiveThread(p.threadId);
      return { ok: true as const };
    },
    "threads.unarchive": async (p) => ({ thread: core.unarchiveThread(p.threadId) }),
    "threads.linkTask": async (p) => {
      const { thread, task } = core.linkThreadToTask(p.threadId, p.taskId);
      return task ? { thread, task } : { thread };
    },
    "threads.bulk": async (p) => {
      const changed = core.bulkUpdateThreads(p.threadIds, p.action);
      return { updated: changed.length, threadIds: changed.map((thread) => thread.id) };
    },
    "threads.links.list": async (p) => ({ items: core.listThreadLinks(p) }),
    "threads.links.attach": async (p, ctx) => core.attachThreadLink({ ...p, createdBy: p.createdBy ?? actor(ctx) }),
    "threads.links.update": async (p) => ({ link: core.updateThreadLink(p.id, p) }),
    "threads.links.remove": async (p) => ({ ok: true as const, link: core.removeThreadLink(p.id) }),

    "agents.list": async () => {
      const defaultRoleId = core.getDefaultRoleId();
      return defaultRoleId ? { roles: core.listRoles(), defaultRoleId } : { roles: core.listRoles() };
    },
    "agents.upsert": async (p) => core.upsertRole(p),
    "runs.list": async (p) => core.listRuns(p),
    "runs.cancel": async (p) => ({ run: core.cancelRun(p.runId) }),

    "decisions.list": async (p) => core.listDecisions(p),
    "decisions.resolve": async (p, ctx) => core.resolveDecision(p.id, p.resolution, actor(ctx)),
    "quietTime.get": async () => ({ config: core.getQuietTime() }),
    "quietTime.set": async (p) => ({ config: core.setQuietTime(p.config) }),

    "memory.search": async (p) => {
      const { hits } = await core.memory.searchMemory(p);
      // Episodes are FTS matches with short previews; facts keep their hybrid ranking in `hits`.
      const { episodes } = core.memory.listEpisodes({ query: p.query, limit: Math.min(p.limit, 20), maxContentChars: 600 });
      return { hits, episodes };
    },
    "memory.episodes.list": async (p) => core.memory.listEpisodes(p),
    "memory.episodes.get": async (p) => {
      const episode = core.memory.getEpisode(p.id);
      if (!episode) throw new HelmError("not_found", `episode not found: ${p.id}`);
      return { episode: { ...episode, contentLength: episode.content.length, truncated: false } };
    },
    "memory.facts.list": async (p) => core.memory.listFacts(p),
    "memory.facts.history": async (p) => core.memory.getFactHistory(p),
    "memory.blocks.list": async (p) => core.memory.listWorkingBlocks(p),
    "memory.blocks.create": async (p, ctx) => core.memory.createWorkingBlock({ ...p, updatedBy: actor(ctx) }),
    "memory.blocks.update": async (p, ctx) => core.memory.updateWorkingBlock({ ...p, updatedBy: actor(ctx) }),
    "memory.matters.list": async (p) => core.matters.list(p),
    "memory.matters.get": async (p) => ({ matter: core.matters.require(p.id) }),
    "memory.matters.search": async (p) => ({ matters: await core.matters.search(p) }),
    "memory.matters.create": async (p, ctx) => ({
      matter: core.matters.create({
        title: p.title,
        summary: p.summary,
        evidence: { sourceKind: "user_ui", sourceKey: actor(ctx), body: p.body?.trim() || p.summary || p.title, metadata: { by: actor(ctx) } },
        associations: p.associations.map((a) => ({ ...a, origin: "explicit" as const })),
      }),
    }),
    "memory.matters.update": async (p, ctx) => ({
      matter: core.matters.update({
        id: p.id,
        expectedLockVersion: p.expectedLockVersion,
        title: p.title,
        summary: p.summary,
        ...(p.note ? { note: { sourceKind: "user_ui" as const, sourceKey: actor(ctx), body: p.note, metadata: { by: actor(ctx) } } } : {}),
        ...(p.addAssociations?.length
          ? { addAssociations: p.addAssociations.map((a) => ({ ...a, origin: "explicit" as const })) }
          : {}),
        ...(p.removeAssociationIds?.length ? { removeAssociationIds: p.removeAssociationIds } : {}),
      }),
    }),
    "memory.matters.archive": async (p) => ({ matter: core.matters.archive(p) }),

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
