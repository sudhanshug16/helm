import {
  cleanName,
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
import { badRequest, HelmError, notFound } from "./util/errors";

/** Context passed by transports: who is calling. */
export interface RpcContext {
  /** Actor id recorded on breadcrumbs (owner id, team member id, or agent role id). */
  actorId?: string;
  actorType?: "owner" | "team_member" | "agent";
  actorName?: string;
}

const mapToolCalls = (message: ThreadMessage, change: (call: ToolCall) => ToolCall): ThreadMessage =>
  ({ ...message, toolCalls: message.toolCalls.map(change) });

/** What a client asked to leave out of tool values, which are most of a chat's bytes. `messages`: newest first, as the budget goes to the newest. */
function trimToolCalls(
  messages: ThreadMessage[],
  { toolPreviewChars: chars, toolBudgetChars: budget, toolRowBudgetChars: rowBudget }: { toolPreviewChars?: number; toolBudgetChars?: number; toolRowBudgetChars?: number },
): ThreadMessage[] {
  if (chars === undefined && budget === undefined && rowBudget === undefined) return messages;
  const fit = rowBudget !== undefined ? toolRowBudget(rowBudget) : budget !== undefined ? toolValueBudget(budget) : undefined;
  return messages.map((m) => mapToolCalls(m, (call) => {
    const short = chars === undefined ? call : previewToolCall(call, chars);
    return fit ? fit(short) : short;
  }));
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

    "skills.list": async (p) => ({ skills: core.skills.list(p) }),
    "skills.get": async (p) => ({ skill: core.skills.require("id" in p ? p.id : p.slug) }),
    "skills.upsert": async (p) => ({ skill: core.skills.upsert(p) }),
    "skills.archive": async (p) => ({ skill: core.skills.archive(p.id, p.archived) }),
    "habits.list": async (p) => ({ habits: core.habits.list(p) }),
    "habits.upsert": async (p) => ({ habit: core.habits.upsert(p) }),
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
    "threads.get": async (p) => ({ thread: core.threads.requireVisible(p.threadId) }),
    "threads.create": async (p) => ({ thread: core.createThread(p) }),
    "threads.messages": async (p) => {
      core.threads.requireVisible(p.threadId);
      const page = core.listThreadMessages(p.threadId, { limit: p.limit, cursor: p.cursor });
      return { ...page, items: trimToolCalls(page.items, p) };
    },
    "threads.changes": async (p) => {
      const page = core.threadChanges(p);
      return { ...page, messages: trimToolCalls(page.messages.reverse(), p) };
    },
    "threads.message": async (p) => {
      if (p.threadId) core.threads.requireVisible(p.threadId);
      const found = core.threads.getMessage(p.messageId, p);
      if (!found) throw notFound("message", p.messageId);
      core.threads.requireVisible(found.threadId);
      const message = p.toolCallId === undefined ? found : { ...found, toolCalls: found.toolCalls.filter((call) => call.id === p.toolCallId) };
      const chars = p.toolPreviewChars;
      return { message: chars === undefined ? message : mapToolCalls(message, (call) => previewToolCall(call, chars)) };
    },
    "threads.send": async (p, ctx) => {
      core.threads.requireVisible(p.threadId);
      if (p.timezone) core.noteTimezone(p.timezone);
      return core.sendToThread(p.threadId, {
        ...(p.messageId && { id: p.messageId }),
        content: p.content,
        attachments: p.attachments,
        authorType: ctx?.actorType ?? "owner",
        authorId: actor(ctx),
        authorName: ctx?.actorName ?? "",
        wake: p.wake,
        targetPodId: p.targetPodId,
        ...(p.delivery ? { delivery: p.delivery } : {}),
        fromPhone: p.from === "phone",
      });
    },
    "threads.search": async (p) => core.searchThreads(p),
    "threads.find": async (p) => core.findInThread(p),
    "threads.editMessage": async (p) => core.editThreadMessage(p.threadId, p.messageId, p.content, { wake: p.wake }),
    "threads.markRead": async (p) => {
      core.threads.requireVisible(p.threadId);
      core.markThreadRead(p.threadId);
      return { ok: true as const };
    },
    "threads.markUnread": async (p) => {
      core.threads.requireVisible(p.threadId);
      core.markThreadUnread(p.threadId);
      return { ok: true as const };
    },
    "threads.rename": async (p) => {
      core.threads.requireVisible(p.threadId);
      const title = cleanName(p.title, 200);
      if (!title) throw badRequest("Thread title cannot be empty");
      const thread = core.retitleThread(p.threadId, title) ?? core.threads.requireVisible(p.threadId);
      return { thread };
    },
    "threads.archive": async (p) => {
      core.threads.requireVisible(p.threadId);
      core.archiveThread(p.threadId);
      return { ok: true as const };
    },
    "threads.unarchive": async (p) => {
      core.threads.requireVisible(p.threadId);
      return { thread: core.unarchiveThread(p.threadId) };
    },
    "threads.setPod": async (p) => {
      core.threads.requireVisible(p.threadId);
      return { thread: core.setThreadPod(p.threadId, p.podId, p.only) };
    },
    "threads.linkTask": async (p) => {
      core.threads.requireVisible(p.threadId);
      const { thread, task } = core.linkThreadToTask(p.threadId, p.taskId);
      return task ? { thread, task } : { thread };
    },
    "threads.bulk": async (p) => {
      for (const threadId of p.threadIds) {
        if (core.threads.get(threadId)?.kind === "system_internal") core.threads.requireVisible(threadId);
      }
      const changed = core.bulkUpdateThreads(p.threadIds, p.action);
      return { updated: changed.length, threadIds: changed.map((thread) => thread.id) };
    },
    "threads.links.list": async (p) => {
      if (p.threadId) core.threads.requireVisible(p.threadId);
      return {
        items: core.listThreadLinks(p).filter((link) => core.threads.get(link.threadId)?.kind !== "system_internal"),
      };
    },
    "threads.links.attach": async (p, ctx) => {
      core.threads.requireVisible(p.threadId);
      return core.attachThreadLink({ ...p, createdBy: p.createdBy ?? actor(ctx) });
    },
    "threads.links.update": async (p) => {
      const existing = core.threadLinks.get(p.id);
      if (existing) core.threads.requireVisible(existing.threadId);
      return { link: core.updateThreadLink(p.id, p) };
    },
    "threads.links.remove": async (p) => {
      const existing = core.threadLinks.get(p.id);
      if (existing) core.threads.requireVisible(existing.threadId);
      return { ok: true as const, link: core.removeThreadLink(p.id) };
    },

    "agents.list": async () => {
      const defaultRoleId = core.getDefaultRoleId();
      return defaultRoleId ? { roles: core.listRoles(), defaultRoleId } : { roles: core.listRoles() };
    },
    "agents.upsert": async (p) => core.upsertRole(p),
    "runs.list": async (p) => core.listRuns(p),
    "runs.cancel": async (p) => ({ run: core.cancelRun(p.runId) }),
    "runPlacement.get": async () => ({ placement: core.getRunPlacement() }),
    "runPlacement.set": async (p) => ({ placement: core.setRunPlacement(p.placement) }),

    "quietTime.get": async () => ({ config: core.getQuietTime() }),
    "quietTime.set": async (p) => ({ config: core.setQuietTime(p.config) }),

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

    "connectors.list": async () => core.listConnectors(),
    "connectors.upsert": async (p) => core.upsertConnector(p),

    "connectors.delete": async (p) => {
      core.deleteConnector(p.id);
      return { ok: true as const };
    },

    "mesh.pods.list": async () => core.listPods(),
    "mesh.cursor": async () => ({ cursor: core.getSyncCursor() }),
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
