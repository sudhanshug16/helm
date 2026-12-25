import type { MockMcp, World } from "./types";

const str = { type: "string" };
const int = (min = 1, max?: number) => ({ type: "integer", minimum: min, ...(max ? { maximum: max } : {}) });
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: "object", additionalProperties: false, properties, required });

type Row = Record<string, any>;

/** Business-records server with the real server's tool names, schemas, and error wording; rows are invented. */
export function recordsMcp(resources: Record<string, { rows: Row[]; scopes?: string[] }>, id = "noscrubs"): MockMcp {
  const need = (name: string) => {
    const r = resources[name];
    if (!r) throw new Error(JSON.stringify({ error: `Unknown resource: ${name}. Use schema_describe to list resources.`, code: "invalid_input" }));
    return r;
  };
  return {
    id,
    tools: [
      { name: "schema_describe", description: "List exposed resources, or describe one: safe columns and types, enums, includes, scopes, extra fields, and write actions.", inputSchema: obj({ resource: str }) },
      {
        name: "records_query", description: "Page through one resource with filters, allowlisted scopes and includes, and a sort. Use schema_describe first.",
        inputSchema: obj({
          resource: str,
          filters: { type: "array", maxItems: 20, items: obj({ field: str, op: { type: "string", enum: ["eq", "neq", "in", "gt", "gte", "lt", "lte", "ilike", "is_null"] }, value: {} }, ["field", "op"]) },
          scopes: { type: "array", items: str, maxItems: 10 }, includes: { type: "array", items: str, maxItems: 10 },
          sort: obj({ field: str, dir: { type: "string", enum: ["asc", "desc"] } }, ["field"]), page: int(1, 100), page_size: int(1, 100),
        }, ["resource"]),
      },
      { name: "records_get", description: "One record by id with allowlisted includes and the resource's extra fields.", inputSchema: obj({ resource: str, id: int(), includes: { type: "array", items: str, maxItems: 10 } }, ["resource", "id"]) },
    ],
    call(tool, a) {
      if (tool === "schema_describe") {
        if (!a.resource) return { resources: Object.keys(resources) };
        const { rows, scopes = [] } = need(a.resource);
        return { resource: a.resource, columns: Object.fromEntries(Object.entries(rows[0] ?? {}).map(([k, v]) => [k, typeof v === "number" ? "integer" : /_at$/.test(k) ? "datetime" : "string"])), scopes, includes: [] };
      }
      const { rows } = need(a.resource);
      if (tool === "records_get") {
        const row = rows.find((r) => r.id === a.id);
        if (!row) throw new Error(JSON.stringify({ error: `${a.resource} ${a.id} not found`, code: "not_found" }));
        return { record: row };
      }
      let out = rows;
      for (const f of a.filters ?? []) {
        if (!(f.field in (rows[0] ?? {}))) throw new Error(JSON.stringify({ error: `Unknown or hidden field: ${f.field}`, code: "invalid_input" }));
        const like = (v: unknown) => new RegExp(`^${String(f.value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, ".*")}$`, "i").test(String(v));
        const ops: Record<string, (v: any) => boolean> = {
          eq: (v) => v == f.value, neq: (v) => v != f.value, in: (v) => [f.value].flat().some((x) => x == v), gt: (v) => v > f.value, gte: (v) => v >= f.value,
          lt: (v) => v < f.value, lte: (v) => v <= f.value, ilike: like, is_null: (v) => (v === null) === (f.value ?? true),
        };
        out = out.filter((r) => ops[f.op]!(r[f.field]));
      }
      if (a.sort) out = [...out].sort((x, y) => (x[a.sort.field] > y[a.sort.field] ? 1 : -1) * (a.sort.dir === "desc" ? -1 : 1));
      const size = a.page_size ?? 25, page = a.page ?? 1;
      return { rows: out.slice((page - 1) * size, page * size), page, page_size: size, total: out.length };
    },
  };
}

export interface MockPr {
  /** T3 thread that opened it. */
  threadId: string; number: number; title: string; state: "open" | "closed" | "merged"; headSha: string;
  /** Last known check counts, as T3 reports them. */
  checks?: { passed: number; failed: number; pending: number };
}
export interface MockThread { threadId: string; title: string; status: "idle" | "running" | "completed" | "failed"; projectId?: string; archived?: boolean; branch?: string; messages: { role: "user" | "assistant"; text: string }[] }
export interface T3State { projects: { id: string; title: string; workspaceRoot: string }[]; threads: MockThread[]; prs: MockPr[]; repo: string }

const ENV = "11111111-2222-4333-8444-555555555555";

/** T3 Code's MCP server: the subset Helm uses, with its real names, descriptions, limits, and error wording. */
export function t3Mcp(init: Partial<T3State>, id = "t3code"): MockMcp {
  const s: T3State = { projects: [{ id: "proj-app", title: "app", workspaceRoot: "/home/dev/app" }], threads: [], prs: [], repo: "acme/app", ...structuredClone(init) };
  const link = (t: MockThread) => `[${t.title}](t3-thread://v2/${ENV}/${t.threadId})`;
  const fail = (code: string, message: string): never => { throw new Error(JSON.stringify({ _tag: "OrchestratorMcpFailure", code, message })); };
  const thread = (threadId: string) => s.threads.find((t) => t.threadId === threadId) ??
    fail("thread_not_found", threadId === ENV ? `\`${ENV}\` is this environment's id, not a thread id. In \`t3-thread://v2/<environmentId>/<threadId>\`, pass the final segment as threadId.` : `Thread ${threadId} was not found.`);
  const view = (t: MockThread) => ({ threadId: t.threadId, title: t.title, link: link(t), status: t.status, archived: !!t.archived, branch: t.branch ?? null, projectId: t.projectId ?? s.projects[0]!.id });
  const env = { environmentId: str };
  return {
    id,
    tools: [
      { name: "t3_project_list", description: "List projects. Pages can shift.", inputSchema: obj({ ...env, cursor: int(0), limit: int() }) },
      { name: "t3_environment_links", description: "List linked environments (the user's other machines) and whether each answers now.", inputSchema: obj({}) },
      { name: "t3_thread_interrupt", description: "Stop a thread's running turn.", inputSchema: obj({ ...env, threadId: str }, ["threadId"]) },
      { name: "t3_thread_list", description: "Newest first by project or `allProjects`.", inputSchema: obj({ ...env, projectId: str, allProjects: { type: "boolean" }, archived: { type: "boolean" }, titleContains: str, cursor: int(0), limit: int() }) },
      { name: "t3_thread_search", description: "Search active non-subagent threads by title, branch, PR, project, then messages. `projectId`: one project, else yours, else all outside a thread. Not exhaustive.", inputSchema: obj({ ...env, query: str, projectId: str, limit: int(1, 50) }, ["query"]) },
      { name: "t3_thread_read", description: "Read any thread by id. View `messages` (default) or `activity` (all items). Newest first.", inputSchema: obj({ ...env, threadId: str, view: { type: "string", enum: ["messages", "activity"] }, limit: int(), beforePosition: int(0), afterPosition: int(-1), maxCharsPerItem: int(), runLimit: int() }, ["threadId"]) },
      { name: "t3_thread_launch", description: "Top-level thread. Task in `message`. Outside a thread: `projectId` or `scratch`. Follow: `t3_thread_read`/`t3_thread_wait`. Cite `link`.", inputSchema: obj({ ...env, title: str, message: str, projectId: str, scratch: { type: "boolean" }, modelSelection: { type: "object" }, workspaceStrategy: { type: "object" }, notifyOnCompletion: { type: "boolean" }, clientRequestId: str, runtimeMode: str, interactionMode: str, generateTitle: { type: "boolean" }, delegatedFrom: { type: "object" }, reviewPullRequest: str, outputSchema: { type: "object" } }, ["title"]) },
      { name: "t3_thread_send", description: "Message a thread whose modes are within yours. `mode:'auto'` starts an idle thread, steers a running turn, or queues.", inputSchema: obj({ ...env, threadId: str, message: str, mode: { type: "string", enum: ["auto", "queue", "steer", "restart"] }, clientRequestId: str, freshContext: { type: "boolean" }, outputSchema: { type: "object" } }, ["threadId", "message"]) },
      { name: "t3_thread_wait", description: "Wait for a thread's run. No `runId`: latest. Idle: at once.", inputSchema: obj({ ...env, threadId: str, runId: str, timeoutMs: { type: "number" }, untilDelegatedWorkSettled: { type: "boolean" }, untilOutput: { type: "boolean" } }, ["threadId"]) },
      { name: "t3_thread_organize", description: "Archive, unarchive, settle, snooze or pin threads.", inputSchema: obj({ ...env, threadIds: { type: "array", items: str }, threadId: str, action: str }) },
      { name: "list_thread_pull_requests", description: "List a thread's PRs, with last known state and stack order (bottom to top). Not an end-of-work check.", inputSchema: obj({ ...env, threadId: str, cursor: str, states: { type: "array", items: { type: "string", enum: ["open", "closed", "merged"] } } }) },
      { name: "pull_request_list", description: "List PRs in this thread's repository, recently updated first.", inputSchema: obj({ ...env, query: str, state: { type: "string", enum: ["all", "open", "closed", "merged"] }, involvement: { type: "string", enum: ["all", "reviewing", "authored"] }, limit: int(1, 100), cursor: str }) },
      { name: "pull_request_read", description: "PR state and check counts.", inputSchema: obj({ ...env, number: int(), repository: str, include: { type: "array", items: { type: "string", enum: ["body", "checks", "threads", "comments", "diff", "artifacts"] } }, includeResolved: { type: "boolean" }, cursor: str }) },
      { name: "pull_request_merge", description: "Merge a PR. Refuses if the head moved from expectedHeadSha (headSha in pull_request_read).", inputSchema: obj({ ...env, number: int(), repository: str, expectedHeadSha: str, method: { type: "string", enum: ["merge", "squash", "rebase"] }, auto: { type: "boolean" } }, ["expectedHeadSha"]) },
    ],
    call(tool, a, world: World) {
      world.state.t3 = s;
      switch (tool) {
        case "t3_project_list": return { projects: s.projects, nextCursor: null };
        case "t3_environment_links": return { environmentId: ENV, links: [] };
        case "t3_thread_interrupt": { const t = thread(a.threadId); t.status = "idle"; return view(t); }
        case "t3_thread_list": return { threads: s.threads.filter((t) => !!t.archived === !!a.archived && (!a.titleContains || t.title.toLowerCase().includes(a.titleContains.toLowerCase()))).map(view), nextCursor: null };
        case "t3_thread_search": {
          const q = String(a.query).toLowerCase().split(/\s+/);
          return { matches: s.threads.filter((t) => !t.archived && q.some((w) => `${t.title} ${t.branch} ${t.messages.map((m) => m.text).join(" ")}`.toLowerCase().includes(w))).map(view) };
        }
        case "t3_thread_read": { const t = thread(a.threadId); return { thread: view(t), items: t.messages.map((m, position) => ({ position, type: `${m.role}_message`, text: m.text })).reverse(), hasMore: false }; }
        case "t3_thread_wait": { const t = thread(a.threadId); return { ...view(t), timedOut: t.status === "running", output: null }; }
        case "t3_thread_launch": {
          if (!a.projectId && !a.scratch) fail("invalid_request", "Pass projectId or scratch: this MCP client is not running inside a T3 thread.");
          if (a.projectId && !s.projects.some((p) => p.id === a.projectId)) fail("invalid_request", "The project was not found.");
          const t: MockThread = { threadId: `mcp:launch:${s.threads.length + 1}`, title: a.title, status: "running", projectId: a.projectId, messages: a.message ? [{ role: "user", text: a.message }] : [] };
          s.threads.push(t);
          return view(t);
        }
        case "t3_thread_send": {
          const t = thread(a.threadId);
          if (t.archived) fail("thread_not_sendable", `Thread ${t.threadId} is archived and cannot receive messages.`);
          t.messages.push({ role: "user", text: a.message });
          t.status = "running";
          return { ...view(t), runId: `run:${t.threadId}:${t.messages.length}` };
        }
        case "t3_thread_organize": { for (const x of a.threadIds ?? [a.threadId]) { const t = thread(x); if (/^(archive|unarchive)$/.test(a.action)) t.archived = a.action === "archive"; } return { ok: true }; }
        case "list_thread_pull_requests": {
          if (!a.threadId) throw new Error("Pass threadId: this MCP client is not running inside a T3 thread.");
          const t = thread(a.threadId);
          return { pullRequests: s.prs.filter((p) => p.threadId === t.threadId && (!a.states || a.states.includes(p.state))).map((p) => ({ repository: s.repo, number: p.number, title: p.title, state: p.state, url: `https://github.com/${s.repo}/pull/${p.number}`, headSha: p.headSha, checks: p.checks ?? null })), nextCursor: null };
        }
        case "pull_request_list": case "pull_request_read": case "pull_request_merge":
          throw new Error("Pass threadId: this MCP client is not running inside a T3 thread.");
      }
      throw new Error(`Tool not found: ${tool}`);
    },
  };
}

/** Calls that reached one mock tool. */
export const calls = (world: World, name: string) => world.calls.filter((c) => c.name === name);
