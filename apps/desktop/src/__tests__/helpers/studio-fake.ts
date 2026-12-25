import {
  actionAvailability,
  type AppDoc,
  type AppId,
  applyStudioEdit,
  buildBatchActionCall,
  buildQueryCall,
  createBlankApp,
  type ComponentId,
  normalizeQueryResult,
  planPageQueries,
  type QueryId,
  resolvePageParams,
  studioAskPage,
  type StudioActionAvailability,
  type StudioAppSummary,
  type StudioComponent,
  type StudioConnectionMetadata,
  type StudioHistoryEntry,
  type StudioLiveActionResult,
  type StudioLivePageResult,
  type StudioAskTurn,
  type StudioOp,
  type StudioQuery,
  type StudioQueryResult,
  type StudioRow,
  type StudioToolCall,
  validateApp,
} from "@helm/protocol";
import type { StudioApi } from "../../views/studio/api";
import { samplePageRun } from "../../views/studio/model";
import { STUDIO_SAMPLE_CONNECTION, studioConnections } from "../../views/studio/starters";

/** What helmd's publish does to sample queries: the same doc on `to`, as ops. */
function rebindOps(doc: AppDoc, to: string, from: string): StudioOp[] {
  const ops: StudioOp[] = [];
  for (const [queryId, q] of Object.entries(doc.queries) as [QueryId, StudioQuery][]) if (q.connection === from) ops.push({ op: "upsertQuery", queryId, query: { ...q, connection: to } });
  for (const [componentId, c] of Object.entries(doc.components) as [ComponentId, StudioComponent][]) {
    if (c.type === "table" && c.batchAction?.connection === from) ops.push({ op: "updateComponent", componentId, component: { ...c, batchAction: { ...c.batchAction, connection: to } } });
  }
  return ops;
}

/**
 * Test-only, in-memory stand-in for helmd's `studio.*` methods, typed as `StudioApi`. Drafts, history,
 * publish and restore follow the protocol helpers (`applyStudioEdit`, `validateApp`). Live pages run
 * either a call-level `backend` (exact MCP calls via `buildQueryCall` / `normalizeQueryResult`) or, by
 * default, fixture rows from the published document. Every call is recorded in `calls`.
 */

type Stored = {
  draft: AppDoc;
  published: AppDoc | null;
  revisions: Map<number, AppDoc>;
  history: StudioHistoryEntry[];
  turns: StudioAskTurn[];
  createdAt: string;
  updatedAt: string;
  publishedAt: string | null;
};

export type FakeBackend = {
  /** Answer one read tool call with its `structuredContent` (or throw / return `{ isError }`). */
  read(call: StudioToolCall): unknown;
  /** Answer the batch action call. */
  action?(call: StudioToolCall): { ok: true; count?: number; message?: string } | { ok: false; message: string };
  tools?: string[];
};

type FakeEdit = { ops: StudioOp[]; summary: string };

export type FakeStudioOptions = {
  now?: number;
  metadata?: Record<string, StudioConnectionMetadata>;
  backend?: FakeBackend;
  ask?(input: Parameters<StudioApi["ask"]>[0], doc: AppDoc): FakeEdit | Promise<FakeEdit>;
  /** Fixture-mode Live: tools the viewer has (default: every action tool in the App). */
  liveTools?: string[];
  liveAction?(input: Parameters<StudioApi["liveAction"]>[0]): StudioLiveActionResult;
  failSave?: () => Error | undefined;
};

export function fakeStudio(opts: FakeStudioOptions = {}) {
  let clock = opts.now ?? Date.UTC(2026, 11, 12, 15, 0, 0);
  const tick = () => new Date((clock += 1000)).toISOString();
  const store = new Map<AppId, Stored>();
  const calls: { method: string; input: unknown }[] = [];
  const toolCalls: StudioToolCall[] = [];
  // Fixture-only backend state. Never mutate the sample document or a previous page response.
  const attended = new Set<string>();
  const attendanceKey = (connection: string, session: unknown, id: unknown) => JSON.stringify([connection, session, id]);
  const record = (method: string, input: unknown) => calls.push({ method, input: structuredClone(input) });

  const summary = (s: Stored): StudioAppSummary => ({
    id: s.draft.id,
    name: s.draft.name,
    ...(s.draft.description ? { description: s.draft.description } : {}),
    draftRevision: s.draft.revision,
    publishedRevision: s.published?.revision ?? null,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    publishedAt: s.publishedAt,
    hasUnpublishedChanges: !s.published || s.published.revision !== s.draft.revision,
  });
  const must = (appId: AppId) => {
    const s = store.get(appId);
    if (!s) throw new Error(`App ${appId} not found`);
    return s;
  };
  const metadataList = () => Object.values(opts.metadata ?? {});

  /** Put an App straight into the store (tests seed published state this way). */
  const seed = (doc: AppDoc, opt: { publish?: boolean } = {}) => {
    const at = tick();
    const s: Stored = { draft: doc, turns: [], published: opt.publish ? doc : null, revisions: new Map([[doc.revision, doc]]), history: [{ revision: doc.revision, kind: "create", at }], createdAt: at, updatedAt: at, publishedAt: opt.publish ? at : null };
    store.set(doc.id, s);
    return summary(s);
  };

  const livePageFixture = (published: AppDoc, input: Parameters<StudioApi["livePage"]>[0]): StudioLivePageResult => {
    const run = samplePageRun(published, input.pageId, { params: input.params ?? {}, state: input.state ?? {}, now: clock });
    if (attended.size > 0) {
      for (const [queryId, result] of Object.entries(run.results)) {
        const query = published.queries[queryId as QueryId];
        if (query?.resource !== "scrubbers" || query.kind !== "list" || result?.status !== "ok") continue;
        for (const row of result.rows) {
          if (!attended.has(attendanceKey(query.connection, run.params.sessionId, row.id))) continue;
          row.applicant_detail = { ...(row.applicant_detail as StudioRow), application_status: "ORIENTATION_ATTENDED" };
        }
      }
    }
    const tools = opts.liveTools;
    const actions: Record<ComponentId, StudioActionAvailability> = {};
    for (const [id, a] of Object.entries(run.actions) as [ComponentId, StudioActionAvailability][]) {
      const c = published.components[id];
      if (c?.type === "table" && c.batchAction && tools && !tools.includes(c.batchAction.tool)) actions[id] = { available: false, reason: "tool_missing", message: `${c.batchAction.tool} is not available to you.` };
      else actions[id] = a;
    }
    return { appId: published.id, pageId: input.pageId, revision: published.revision, now: new Date(clock).toISOString(), params: run.params, calls: Object.keys(run.results).length, results: run.results as Record<QueryId, StudioQueryResult>, actions };
  };

  const livePageBackend = (published: AppDoc, input: Parameters<StudioApi["livePage"]>[0], backend: FakeBackend): StudioLivePageResult => {
    const resolved = resolvePageParams(published, input.pageId, input.params ?? {});
    if (!resolved.ok) throw new Error(resolved.message);
    const results: Record<QueryId, StudioQueryResult> = {};
    let count = 0;
    for (const stage of planPageQueries(published, input.pageId).stages) {
      for (const queryId of stage) {
        const q = published.queries[queryId];
        if (!q) continue;
        const parent = q.kind === "lookup" || q.kind === "aggregate" ? results[q.via.parent] : undefined;
        const parentRows: StudioRow[] | null | undefined = q.kind === "lookup" || q.kind === "aggregate" ? (parent?.status === "ok" ? parent.rows : null) : undefined;
        const plan = buildQueryCall(published, queryId, { params: resolved.params, state: input.state ?? {}, ...(parentRows !== undefined ? { parentRows } : {}) });
        if (plan.kind === "skip") { results[queryId] = { status: "skipped", reason: plan.reason }; continue; }
        count++;
        toolCalls.push(structuredClone(plan.call));
        try {
          const content = backend.read(plan.call) as { isError?: boolean; message?: string } | undefined;
          results[queryId] = content && typeof content === "object" && content.isError ? { status: "error", message: content.message ?? "Tool error" } : normalizeQueryResult(q, content);
        } catch (error) {
          results[queryId] = { status: "error", message: error instanceof Error ? error.message : String(error) };
        }
      }
    }
    const actions: Record<ComponentId, StudioActionAvailability> = {};
    for (const id of published.pages[input.pageId]?.components ?? []) {
      const c = published.components[id];
      if (c?.type !== "table" || !c.batchAction) continue;
      const rec = c.batchAction.record ? results[c.batchAction.record] : undefined;
      actions[id] = actionAvailability(c.batchAction, { tools: backend.tools ?? [], ...(rec?.status === "ok" && rec.rows[0] ? { record: rec.rows[0] } : {}), now: clock });
    }
    return { appId: published.id, pageId: input.pageId, revision: published.revision, now: new Date(clock).toISOString(), params: resolved.params, calls: count, results, actions };
  };

  const api: StudioApi = {
    async list() {
      record("studio.list", {});
      return { items: [...store.values()].map(summary) };
    },
    async get(appId) {
      record("studio.get", { appId });
      const s = must(appId);
      return { summary: summary(s), draft: s.draft, published: s.published };
    },
    async create(input) {
      record("studio.create", input);
      const doc = createBlankApp({ name: input.name, ...(input.description ? { description: input.description } : {}) });
      const s = must(seed(doc).id);
      return { summary: summary(s), draft: s.draft };
    },
    async save(appId, baseRevision, ops) {
      record("studio.save", { appId, baseRevision, ops });
      const fail = opts.failSave?.();
      if (fail) throw fail;
      const s = must(appId);
      const result = applyStudioEdit(s.draft, { baseRevision, ops }, { metadata: metadataList() });
      if (!result.ok) {
        if (result.reason === "stale_revision") return { ok: false, reason: "stale_revision", message: result.message, draft: s.draft };
        if (result.reason === "op_failed") return { ok: false, reason: "op_failed", message: result.message, opIndex: result.opIndex };
        return { ok: false, reason: "invalid", message: result.message, issues: result.issues };
      }
      s.draft = result.doc;
      s.revisions.set(result.doc.revision, result.doc);
      s.updatedAt = tick();
      s.history.unshift({ revision: result.doc.revision, kind: "save", at: s.updatedAt, summary: `${ops.length} op(s)` });
      return { ok: true, summary: summary(s), draft: s.draft, issues: result.validation.issues };
    },
    async publish(appId, revision) {
      record("studio.publish", { appId, revision });
      const s = must(appId);
      if (revision !== s.draft.revision) return { ok: false, reason: "stale_revision", message: "Draft moved on.", currentRevision: s.draft.revision };
      const [candidate] = metadataList();
      if (studioConnections(s.draft).includes(STUDIO_SAMPLE_CONNECTION) && candidate && metadataList().length === 1) {
        const bound = applyStudioEdit(s.draft, { baseRevision: revision, ops: rebindOps(s.draft, candidate.connection, STUDIO_SAMPLE_CONNECTION) }, { metadata: [candidate] });
        if (bound.ok && bound.validation.publishable) {
          s.draft = bound.doc;
          revision = bound.doc.revision;
          s.revisions.set(revision, bound.doc);
          s.history.unshift({ revision, kind: "save", at: tick(), summary: "Connect live data" });
        }
      }
      const v = validateApp(s.draft, { metadata: metadataList(), requireMetadata: true });
      if (!v.publishable) return { ok: false, reason: "blocked", message: "Fix the listed issues first.", issues: v.issues.filter((i) => i.severity !== "warning") };
      s.published = s.draft;
      s.publishedAt = tick();
      s.history.unshift({ revision, kind: "publish", at: s.publishedAt });
      return { ok: true, summary: summary(s), published: s.published, issues: v.issues, disconnectedPageIds: v.disconnectedPageIds };
    },
    async history(appId, limit = 50) {
      record("studio.history", { appId, limit });
      return { items: must(appId).history.slice(0, limit) };
    },
    async restore(appId, revision, baseRevision) {
      record("studio.restore", { appId, revision, baseRevision });
      const s = must(appId);
      if (baseRevision !== s.draft.revision) return { ok: false, reason: "stale_revision", message: "Draft moved on.", draft: s.draft };
      const content = s.revisions.get(revision);
      if (!content) return { ok: false, reason: "invalid", message: `No revision ${revision}.`, issues: [] };
      s.draft = { ...structuredClone(content), revision: s.draft.revision + 1 };
      s.revisions.set(s.draft.revision, s.draft);
      s.updatedAt = tick();
      s.history.unshift({ revision: s.draft.revision, kind: "restore", restoredFrom: revision, at: s.updatedAt });
      return { ok: true, summary: summary(s), draft: s.draft, issues: validateApp(s.draft).issues };
    },
    async remove(appId) {
      record("studio.delete", { appId });
      return { deleted: store.delete(appId) };
    },
    async metadata(input) {
      record("studio.metadata", input);
      const meta = opts.metadata?.[input.connection] ?? null;
      return { metadata: input.refresh || meta ? meta : null, resourceNames: meta?.resources.map((r) => r.resource) ?? [], ...(meta ? {} : { error: `No metadata for ${input.connection}.` }) };
    },
    async livePage(input) {
      record("studio.live.page", input);
      const s = must(input.appId);
      if (!s.published) throw new Error("This App is not published.");
      return opts.backend ? livePageBackend(s.published, input, opts.backend) : livePageFixture(s.published, input);
    },
    async liveAction(input) {
      record("studio.live.action", input);
      if (opts.liveAction) return opts.liveAction(input);
      const s = must(input.appId);
      if (!s.published) return { ok: false, reason: "unavailable", message: "Not published." };
      if (input.revision !== s.published.revision) return { ok: false, reason: "stale_revision", message: "A newer version was published." };
      const resolved = resolvePageParams(s.published, input.pageId, input.params ?? {});
      if (!resolved.ok) return { ok: false, reason: "invalid", message: resolved.message };
      const plan = buildBatchActionCall(s.published, input.componentId, { params: resolved.params, selectedIds: input.selectedIds });
      if (!plan.ok) return { ok: false, reason: "invalid", message: plan.message };
      toolCalls.push(structuredClone(plan.call));
      if (!opts.backend && plan.call.tool === "scrubber_orientation_sessions_mark_applicant_attended") {
        const { id, scrubber_ids } = plan.call.args;
        if (Array.isArray(scrubber_ids)) {
          for (const scrubber of scrubber_ids) attended.add(attendanceKey(plan.call.connection, id, scrubber));
        }
      }
      const answer = opts.backend?.action?.(plan.call) ?? { ok: true as const };
      return answer.ok ? { ok: true, count: answer.count ?? plan.count, ...(answer.message ? { message: answer.message } : {}) } : { ok: false, reason: "tool_error", message: answer.message };
    },
    async ask(input) {
      record("studio.ask", input);
      const s = must(input.appId);
      if (input.baseRevision !== s.draft.revision) throw new Error("Draft moved on.");
      const createdAt = tick();
      const turn: StudioAskTurn = { ...input, pageId: studioAskPage(s.draft, input.anchor), id: String(s.turns.length + 1), status: "queued", createdAt, updatedAt: createdAt };
      s.turns.push(turn);
      const accepted = structuredClone(turn);
      void (async () => {
        try {
          turn.status = "running";
          if (!opts.ask) throw new Error("Ask isn’t set up on this pod.");
          const edit = await opts.ask(input, s.draft);
          const result = applyStudioEdit(s.draft, { baseRevision: input.baseRevision, ops: edit.ops }, { metadata: metadataList() });
          if (!result.ok) throw new Error(result.message);
          s.draft = result.doc;
          s.updatedAt = tick();
          s.revisions.set(result.doc.revision, result.doc);
          s.history.unshift({ revision: result.doc.revision, kind: "save", at: s.updatedAt, summary: edit.summary });
          turn.status = "applied";
          turn.revision = result.doc.revision;
          turn.summary = edit.summary;
        } catch (error) {
          turn.status = "failed";
          turn.error = error instanceof Error ? error.message : String(error);
        }
        turn.updatedAt = tick();
      })();
      return { turn: accepted };
    },
    async chat(appId) {
      record("studio.chat", { appId });
      const s = must(appId);
      return { items: structuredClone(s.turns), revision: s.draft.revision };
    },
  };

  return {
    api,
    calls,
    toolCalls,
    seed,
    store,
    methods: () => calls.map((c) => c.method),
  };
}
