import {
  Allowance, Breadcrumb, canTransitionTask, formatTaskKey, instantiateRole, isFactCurrent, newId, nowIso,
  parseRpcParams, parseTaskKey, PROTOCOL_VERSION, RpcMethods, Task, Thread, ThreadMessage, type AgentRun, type AgentRole, type HelmStreamEvent,
  type RpcMethod, type RpcInput, type RpcOutput, type RpcHandlers, type ThreadId,
} from "@helm/protocol";
import { createDemoData } from "./demo-data";
import { HelmRpcError, type HelmTransport } from "./helm-client";

function page<T>(items: T[], { cursor, limit }: { cursor?: string; limit: number }) {
  const start = Number(cursor ?? 0);
  return { items: items.slice(start, start + limit), nextCursor: start + limit < items.length ? String(start + limit) : undefined };
}

function required<T>(item: T | undefined): T {
  if (!item) throw new HelmRpcError("not_found", "This item is no longer available.");
  return item;
}

export class DemoTransport implements HelmTransport {
  private data = createDemoData();
  private taskNumber = Math.max(...this.data.tasks.map((task) => parseTaskKey(task.key)));
  private timers = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private readonly emit: (event: HelmStreamEvent) => void) {}

  dispose() {
    this.timers.forEach(clearTimeout);
    this.timers.clear();
  }

  private mainThread(role: AgentRole) {
    const thread = Thread.parse({
      id: newId("thread"), roleId: role.id, title: role.name, kind: "role_main", createdAt: nowIso(), updatedAt: nowIso(),
    });
    this.data.threads.push(thread);
    this.emit({ type: "thread.created", thread });
  }

  private breadcrumb(taskId: Task["id"], kind: Breadcrumb["kind"], label: string, actorId = "owner", payload = {}) {
    const breadcrumb = Breadcrumb.parse({ id: newId("breadcrumb"), taskId, kind, label, actorId, payload, createdAt: nowIso() });
    this.data.breadcrumbs.push(breadcrumb);
    this.emit({ type: "breadcrumb.added", breadcrumb });
    return breadcrumb;
  }

  private archive(threadId: ThreadId, explicit = true) {
    const thread = required(this.data.threads.find((item) => item.id === threadId));
    if (thread.kind === "role_main" && explicit) throw new HelmRpcError("conflict", "A role’s main thread stays active.");
    Object.assign(thread, { status: "archived", updatedAt: nowIso() });
    this.emit({ type: "thread.updated", thread });
  }

  private run(thread: Thread, roles: AgentRole[]) {
    const role = required(roles.find((item) => item.id === thread.roleId));
    const run: AgentRun = {
      id: newId("run"), agentId: role.id, threadId: thread.id, taskId: thread.taskId, podId: this.data.pods[0]!.id,
      model: role.modelConfig.model, status: "running", inputTokens: 0, outputTokens: 0,
      cachedTokens: 0, estimatedCostUsd: 0, startedAt: nowIso(), summary: "Reviewing the thread",
    };
    this.data.runs.push(run);
    this.emit({ type: "run.started", run });
    if (thread.taskId) this.breadcrumb(thread.taskId, "agent_run_started", `${role.name} started a run`, role.id);

    const id = newId("message");
    const first = "I’ve picked up the request. ";
    const rest = "In this demo, I can track the work and record updates in the thread.";
    this.timers.set(run.id, setTimeout(() => {
      this.emit({ type: "message.delta", messageId: id, threadId: thread.id, runId: run.id, delta: first });
      this.timers.set(run.id, setTimeout(() => {
        this.timers.delete(run.id);
        const message = ThreadMessage.parse({
          id, threadId: thread.id, authorType: "agent", authorId: role.id, authorName: role.name,
          content: first + rest, runId: run.id, createdAt: nowIso(),
        });
        this.data.messages.push(message);
        this.emit({ type: "message.created", message });
        Object.assign(thread, { unreadCount: thread.unreadCount + 1, updatedAt: message.createdAt });
        this.emit({ type: "thread.updated", thread });
        Object.assign(run, { status: "completed", inputTokens: 1120, outputTokens: 47, finishedAt: nowIso(), summary: "Reviewed the request" });
        this.emit({ type: "run.finished", run });
        if (thread.taskId) this.breadcrumb(thread.taskId, "agent_run_finished", `${role.name} finished a run`, role.id);
      }, 620));
    }, 480));
    return run.id;
  }

  private readonly handlers: RpcHandlers<void> = {
    "system.health": async () => ({ ok: true, podId: this.data.pods[0]!.id, version: "demo", protocolVersion: PROTOCOL_VERSION, uptimeSec: 0 }),
    "tasks.list": async (args) => {
      const query = (args.query ?? "").toLowerCase();
      return page(this.data.tasks.filter((task) =>
        (!args.status || args.status.includes(task.status)) && (!args.domain || task.domain === args.domain) &&
        (!args.roleId || task.ownerRoleId === args.roleId)
        && [task.title, task.key, task.pr?.number ? `#${task.pr.number}` : ""].join(" ").toLowerCase().includes(query)
      ).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), args);
    },
    "tasks.get": async (args) => {
      const task = required(this.data.tasks.find((task) => "id" in args ? task.id === args.id : task.key === args.key));
      return { task, breadcrumbs: this.data.breadcrumbs.filter((item) => item.taskId === task.id) };
    },
    "tasks.create": async (input) => {
      const time = nowIso();
      const task = Task.parse({ ...input, id: newId("task"), key: formatTaskKey(++this.taskNumber), createdBy: "Sudhanshu", createdAt: time, updatedAt: time });
      this.data.tasks.push(task);
      this.emit({ type: "task.created", task });
      this.breadcrumb(task.id, "task_created", "Created task");
      return { task };
    },
    "tasks.update": async ({ id, patch }) => {
      const task = required(this.data.tasks.find((item) => item.id === id));
      if (patch.status && !canTransitionTask(task.status, patch.status)) throw new HelmRpcError("conflict", "This status transition is unavailable.");
      const before = { ...task };
      const stamp = nowIso();
      Object.assign(task, patch, { updatedAt: stamp }, patch.pr === null ? { pr: undefined } : {},
        patch.ownerRoleId === null ? { ownerRoleId: undefined } : {}, patch.dueAt === null ? { dueAt: undefined } : {});
      if (task.status !== before.status) {
        task.shippedAt = task.status === "shipped" ? stamp : before.shippedAt;
        task.archivedAt = task.status === "archived" ? stamp : undefined;
        this.breadcrumb(id, "status_changed", `Moved to ${task.status.replaceAll("_", " ")}`, "owner", { from: before.status, to: task.status });
        if (task.status === "shipped") {
          this.data.threads.filter((item) => item.taskId === id && item.autoArchiveOnTaskLand && item.status === "active")
            .forEach((item) => this.archive(item.id, false));
        }
      }
      if (task.priority !== before.priority) this.breadcrumb(id, "priority_changed", `Changed priority to ${task.priority}`);
      this.emit({ type: "task.updated", task, changed: Object.keys(patch) });
      return { task };
    },
    "tasks.comment": async ({ id, text }) => {
      required(this.data.tasks.find((item) => item.id === id));
      return { breadcrumb: this.breadcrumb(id, "comment", text) };
    },
    "threads.list": async (args) => page(this.data.threads.filter((thread) =>
      (!args.roleId || thread.roleId === args.roleId) && (!args.taskId || thread.taskId === args.taskId) &&
      (!args.status || thread.status === args.status)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)), args),
    "threads.create": async (input) => {
      const role = required(this.data.roles.find((item) => item.id === input.roleId));
      const task = input.taskId ? required(this.data.tasks.find((item) => item.id === input.taskId)) : undefined;
      const thread = Thread.parse({ ...input, id: newId("thread"), createdAt: nowIso(), updatedAt: nowIso(),
        autoArchiveOnTaskLand: !!task && input.kind === "side_chat" && role.autoArchiveSideChats });
      this.data.threads.push(thread);
      if (task && input.kind === "task_thread") {
        task.threadId = thread.id;
        this.emit({ type: "task.updated", task, changed: ["threadId"] });
      }
      this.emit({ type: "thread.created", thread });
      return { thread };
    },
    "threads.messages": async (args) => page(this.data.messages.filter((item) => item.threadId === args.threadId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id)), args),
    "threads.send": async ({ threadId, content, attachments, wake }) => {
      const thread = required(this.data.threads.find((item) => item.id === threadId));
      if (thread.status === "archived") throw new HelmRpcError("conflict", "This thread is archived.");
      const message = ThreadMessage.parse({ id: newId("message"), threadId, authorType: "owner",
        authorId: "owner", authorName: "Sudhanshu", content, attachments, createdAt: nowIso() });
      this.data.messages.push(message);
      this.emit({ type: "message.created", message });
      return { message, runId: wake ? this.run(thread, this.data.roles) : undefined };
    },
    "threads.markRead": async ({ threadId }) => {
      const thread = required(this.data.threads.find((item) => item.id === threadId));
      Object.assign(thread, { unreadCount: 0, lastReadAt: nowIso() });
      this.emit({ type: "thread.updated", thread });
      return { ok: true };
    },
    "threads.archive": async ({ threadId }) => {
      this.archive(threadId);
      return { ok: true };
    },
    "agents.list": async () => ({ roles: this.data.roles }),
    "agents.upsert": async ({ id, role }) => {
      if (id) {
        const existing = required(this.data.roles.find((item) => item.id === id));
        Object.assign(existing, role, { updatedAt: nowIso() });
        return { role: existing };
      }
      if (this.data.roles.some((item) => item.slug === role.slug)) throw new HelmRpcError("conflict", "That handle is already taken.");
      const created = instantiateRole(role);
      this.data.roles.push(created);
      this.mainThread(created);
      return { role: created };
    },
    "runs.list": async (args) => page(this.data.runs.filter((run) => (!args.status || args.status.includes(run.status)) &&
      (!args.agentId || args.agentId === run.agentId) && (!args.taskId || args.taskId === run.taskId) &&
      (!args.threadId || args.threadId === run.threadId)), args),
    "runs.cancel": async ({ runId }) => {
      const run = required(this.data.runs.find((item) => item.id === runId));
      clearTimeout(this.timers.get(runId));
      this.timers.delete(runId);
      Object.assign(run, { status: "cancelled", finishedAt: nowIso() });
      this.emit({ type: "run.finished", run });
      return { run };
    },
    "decisions.list": async (args) => page(this.data.decisions.filter((item) =>
      (!args.status || args.status.includes(item.status)) && (!args.taskId || args.taskId === item.taskId)), args),
    "decisions.resolve": async ({ id, resolution }) => {
      const decision = required(this.data.decisions.find((item) => item.id === id));
      if (decision.status !== "pending") throw new HelmRpcError("conflict", "This decision has already been resolved.");
      const time = nowIso();
      const status = resolution.kind === "deny" ? "denied" : resolution.kind === "approve_once" ? "approved_once" : "approved_allowance";
      Object.assign(decision, { status, resolvedAt: time, resolvedBy: "owner" });
      if (decision.taskId) this.breadcrumb(decision.taskId, "decision_resolved", `Decision ${status.replaceAll("_", " ")}`);
      this.emit({ type: "decision.resolved", decision });
      if (resolution.kind !== "approve_allowance") return { decision };
      const allowance = Allowance.parse({ toolPattern: decision.actionTool, targetPattern: decision.actionTarget,
        ...resolution.allowance, roleId: decision.roleId, id: newId("allowance"), grantedBy: "owner", createdAt: time });
      this.data.allowances.push(allowance);
      this.emit({ type: "allowance.changed", allowance });
      return { decision, allowance };
    },
    "allowances.list": async (args) => page(this.data.allowances.filter((a) =>
      (args.includeRevoked || !a.revokedAt) && (!args.roleId || a.roleId === args.roleId)), args),
    "allowances.revoke": async ({ id }) => {
      const allowance = required(this.data.allowances.find((a) => a.id === id));
      allowance.revokedAt = nowIso();
      this.emit({ type: "allowance.changed", allowance });
      return { allowance };
    },
    "quietTime.get": async () => ({ config: this.data.quiet }),
    "quietTime.set": async ({ config }) => {
      this.data.quiet = config;
      this.emit({ type: "quiet_time.changed", config });
      return { config };
    },
    "memory.search": async ({ query, asOf, scopeRoleId, limit }) => {
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = this.data.facts.filter((f) => isFactCurrent(f, asOf ? new Date(asOf) : undefined)
        && (!f.scopeRoleId || f.scopeRoleId === scopeRoleId)).map((fact) => ({
        fact, matchedBy: "hybrid" as const,
        score: query === "*" ? 1 : terms.filter((term) =>
          [fact.entity, fact.predicate, fact.object].join(" ").toLowerCase().includes(term)).length / Math.max(1, terms.length),
      })).filter((item) => item.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
      return { hits };
    },
    "memory.facts.history": async ({ entity, predicate }) => ({ facts: this.data.facts.filter((f) =>
      f.entity.toLowerCase() === entity.toLowerCase() && (!predicate || f.predicate === predicate)) }),
    "memory.blocks.list": async ({ scope, scopeId }) => ({ blocks: this.data.blocks.filter((b) =>
      (!scope || b.scope === scope) && (!scopeId || b.scopeId === scopeId)) }),
    "memory.blocks.update": async ({ id, content, expectedVersion }) => {
      const block = required(this.data.blocks.find((b) => b.id === id));
      if (block.version !== expectedVersion) throw new HelmRpcError("conflict", "The block changed while you were editing. Refresh it and retry.");
      Object.assign(block, { content, version: block.version + 1, updatedBy: "owner", updatedAt: nowIso() });
      this.emit({ type: "memory.block.updated", block });
      return { block };
    },
    "memory.proposals.list": async (args) => page(this.data.proposals.filter((p) => !args.status || p.status === args.status), args),
    "memory.proposals.resolve": async ({ id, approve }) => {
      const proposal = required(this.data.proposals.find((p) => p.id === id));
      if (proposal.status !== "pending") throw new HelmRpcError("conflict", "This proposal has already been resolved.");
      Object.assign(proposal, { status: approve ? "approved" : "rejected", resolvedAt: nowIso() });
      return { proposal };
    },
    "events.list": async (args) => page([], args),
    "routing.rules.list": async () => ({ rules: this.data.rules }),
    "routing.rules.upsert": async ({ rule }) => {
      const next = { ...rule, id: rule.id ?? newId("rule") };
      this.data.rules = this.data.rules.filter((item) => item.id !== next.id).concat(next);
      return { rule: next };
    },
    "connectors.list": async () => ({ connectors: this.data.connectors }),
    "connectors.upsert": async ({ connector }) => {
      const next = { ...connector, id: connector.id ?? newId("connector"), status: connector.status ?? "disconnected" as const };
      this.data.connectors = this.data.connectors.filter((item) => item.id !== next.id).concat(next);
      return { connector: next };
    },
    "mesh.pods.list": async () => ({ pods: this.data.pods }),
  };

  async call<M extends RpcMethod>(method: M, params: RpcInput<M>): Promise<RpcOutput<M>> {
    const result = await this.handlers[method](parseRpcParams(method, params), undefined);
    return RpcMethods[method].output.parse(result) as RpcOutput<M>;
  }
}
