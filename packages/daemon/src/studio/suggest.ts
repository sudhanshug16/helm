import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HelmError } from "@helm/core";
import {
  ACP_DEFAULT_MODEL,
  analyzeAppLinks,
  type AgentRole,
  type AppDoc,
  AppDocSchema,
  applyStudioEdit,
  checkProposalScope,
  type ComponentId,
  componentQueryRefs,
  studioAttachedIds,
  describeStudioOp,
  type ModelConfig,
  newStudioId,
  pageOfComponent,
  type QueryId,
  STUDIO_LIMITS,
  STUDIO_MAX_OPS_PER_EDIT,
  STUDIO_READ_TOOLS,
  STUDIO_RESERVED_TOOLS,
  studioCatalogPrompt,
  type StudioAskTurn,
  type StudioBatchAction,
  type StudioComponent,
  type StudioConnectionMetadata,
  type StudioIssue,
  type StudioOp,
  StudioOpSchema,
  type StudioProposal,
  StudioProposalSchema,
  type StudioSuggestAnchor,
  type StudioSuggestInput,
  StudioSuggestInputSchema,
  validateApp,
} from "@helm/protocol";
import { z } from "zod";
import { ACP_ERRORS, AcpProcess, AcpRpcError, acp, type AcpConfigOption, type AcpRequestPermissionParams } from "../acp/client";
import { resolveAcpLaunch, type Env } from "../acp/presets";
import { roleAllowsMcpServer } from "../agents/mcp-access";
import { HELMD_VERSION } from "../config";
import { LlmError } from "../llm/types";
import type { HelmDaemon } from "../server";
import { errorMessage } from "../util/log";
import { namedConnections, SAMPLE_CONNECTION } from "./connections";
import { currentStudioTrace } from "./live";

/**
 * App Builder proposals for Helm Studio (`studio.suggest` and `studio.ask`).
 *
 * One bounded request to the owner's configured model (the App Builder role
 * when one exists, else the default agent) through Helm's own routing: the
 * direct LLM router with no tools, or a bare ACP session with no MCP servers,
 * an empty working directory and every permission / fs / terminal request
 * refused. The model sees only design context: the App document (which holds
 * no rows or credentials), the anchor, the connection ids its role is granted
 * and schema metadata for those connections.
 *
 * The reply is parsed strictly into typed ops, checked against the anchor's
 * scope, id ownership and the role's MCP grants, applied to a virtual copy and
 * validated. Only the Ask worker can commit a checked proposal directly.
 */

export const STUDIO_APP_BUILDER_SLUG = "app-builder";
/** Wall-clock bound for the one model request. */
export const STUDIO_SUGGEST_TIMEOUT_MS = 120_000;

const MAX_RESOURCES_PER_CONNECTION = 40;
const MAX_COLUMNS_PER_RESOURCE = 150;
const MAX_ENUM_VALUES = 50;
const MAX_METADATA_CHARS = 32_000;
const MAX_CONTEXT_ISSUES = 30;
const MAX_SUMMARY_LINES = 12;
const FRESH_IDS = { page: 4, component: 8, query: 8, definition: 4 } as const;

export type StudioSuggestFailure =
  /** No usable model, credential or harness; or the request failed or timed out. */
  | "model_unavailable"
  /** The reply was not one JSON object with a summary and at least one well-formed op. */
  | "malformed"
  /** An op touches something outside the anchor (directly or by reusing another object's id). */
  | "out_of_scope"
  /** An op would use a connection or tool the App Builder role is not granted. */
  | "not_allowed"
  /** The ops do not apply, or the result has error issues. */
  | "invalid";

/**
 * A suggestion that could not be produced or used. Nothing was changed; the
 * author can keep editing by hand. `data.reason` says why.
 */
export class StudioSuggestError extends HelmError {
  constructor(
    readonly reason: StudioSuggestFailure,
    message: string,
    extra: { issues?: StudioIssue[]; opIndex?: number } = {},
  ) {
    super("unavailable", message, { reason, ...extra });
    this.name = "StudioSuggestError";
  }
}

const MANUAL_HINT = "Nothing was changed. Try a more specific request or edit the draft directly.";

/** The strict shape the model must reply with. */
const ModelReplySchema = z.strictObject({
  summary: z.string().trim().min(1).max(2000),
  ops: z.array(StudioOpSchema).min(1).max(STUDIO_MAX_OPS_PER_EDIT),
});

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Ask the App Builder for a proposal on `doc` (the current stored draft).
 * Returns ops plus a summary and the issues of the draft with the ops applied.
 * Throws `HelmError` (`conflict` / `not_found` / `bad_request`) for a stale or
 * mismatched request, and `StudioSuggestError` when the model is unavailable
 * or its reply cannot be used.
 */
export async function suggestStudioEdit(
  d: HelmDaemon, doc: AppDoc, input: StudioSuggestInput, signal?: AbortSignal,
  /** Only the daemon's Ask worker supplies prior turns and freshly selected metadata. */
  previous?: readonly StudioAskTurn[],
): Promise<StudioProposal> {
  const req = StudioSuggestInputSchema.parse(input);
  const draft = AppDocSchema.parse(doc);
  if (req.appId !== draft.id) throw new HelmError("bad_request", `Suggestion is for App ${req.appId}, not ${draft.id}.`);
  if (req.baseRevision !== draft.revision) {
    throw new HelmError("conflict", `Draft is at revision ${draft.revision}; this suggestion was asked against ${req.baseRevision}. Reload and try again.`, {
      reason: "stale_revision",
      currentRevision: draft.revision,
    });
  }
  checkAnchor(draft, req.anchor);

  const role = builderRole(d);
  if (!role) throw new StudioSuggestError("model_unavailable", `No agent is configured to build Apps. ${MANUAL_HINT}`);
  const connections = allowedConnections(d, role).filter((c) => !previous || req.metadata?.some((m) => m.connection === c.id));
  const metadata = (req.metadata ?? []).filter((m) => connections.some((c) => c.id === m.connection));

  const freshIds = {
    page: Array.from({ length: FRESH_IDS.page }, () => newStudioId("page")),
    component: Array.from({ length: FRESH_IDS.component }, () => newStudioId("component")),
    query: Array.from({ length: FRESH_IDS.query }, () => newStudioId("query")),
    definition: Array.from({ length: FRESH_IDS.definition }, () => newStudioId("definition")),
  };
  const user = buildUserMessage({ doc: draft, anchor: req.anchor, prompt: req.prompt, connections, metadata, freshIds, previous });
  const text = await completeOnce(d, role.modelConfig, SYSTEM_PROMPT, user, signal);
  currentStudioTrace()?.phase("validating");
  return proposalFromReply(draft, req.anchor, text, {
    metadata,
    allowedConnectionIds: connections.map((c) => c.id),
    automatic: previous !== undefined,
    namedConnectionIds: previous && namedConnections(connections, req.prompt).map((s) => s.id),
  });
}

// ---------------------------------------------------------------------------
// Checks (exported for tests and for replaying a proposal)
// ---------------------------------------------------------------------------

export type ProposalCheckContext = {
  /** Metadata the role may read (already filtered to granted connections). */
  metadata: readonly StudioConnectionMetadata[];
  /** Connection ids the App Builder role is granted (registered and enabled). */
  allowedConnectionIds: readonly string[];
  automatic?: boolean;
  namedConnectionIds?: readonly string[];
};

/** Check scope, ownership and grants on the draft these operations will edit. */
export function checkStudioOps(doc: AppDoc, anchor: StudioSuggestAnchor, ops: readonly StudioOp[], ctx: ProposalCheckContext): void {
  const scope = checkProposalScope(doc, anchor, ops);
  if (!scope.ok) {
    const first = scope.outOfScope[0];
    throw new StudioSuggestError("out_of_scope", `The suggestion changes more than the selected ${anchorLabel(doc, anchor)}: ${first?.message ?? "unrelated change"} ${MANUAL_HINT}`, {
      ...(first ? { opIndex: first.opIndex } : {}),
    });
  }
  const ownership = checkIdOwnership(doc, anchor, ops);
  if (ownership) throw new StudioSuggestError("out_of_scope", `${ownership.message} ${MANUAL_HINT}`, { opIndex: ownership.opIndex });
  const grant = checkGrants(doc, ops, ctx);
  if (grant) throw new StudioSuggestError("not_allowed", `${grant.message} ${MANUAL_HINT}`, { opIndex: grant.opIndex });
}

export function proposalFromReply(doc: AppDoc, anchor: StudioSuggestAnchor, text: string, ctx: ProposalCheckContext): StudioProposal {
  const reply = parseModelReply(text);
  const ops = reply.ops;
  checkStudioOps(doc, anchor, ops, ctx);
  const applied = applyStudioEdit(doc, { baseRevision: doc.revision, ops }, { metadata: ctx.metadata });
  if (!applied.ok) {
    if (applied.reason === "op_failed") {
      throw new StudioSuggestError("invalid", `The suggestion does not apply (op ${applied.opIndex + 1}: ${applied.message}). ${MANUAL_HINT}`, { opIndex: applied.opIndex });
    }
    if (applied.reason === "invalid") {
      throw new StudioSuggestError("invalid", `The suggestion would break the App: ${applied.message} ${MANUAL_HINT}`, { issues: applied.issues });
    }
    throw new StudioSuggestError("invalid", `${applied.message} ${MANUAL_HINT}`);
  }

  return StudioProposalSchema.parse({
    baseRevision: doc.revision,
    anchor,
    summary: summarize(doc, reply.summary, ops, applied.validation.issues),
    ops,
    issues: applied.validation.issues,
  });
}

/** Extract and strictly parse the one JSON object the model must reply with. */
export function parseModelReply(text: string): { summary: string; ops: StudioOp[] } {
  const json = extractJsonObject(text);
  if (json === undefined) throw new StudioSuggestError("malformed", `The assistant did not return a proposal. ${MANUAL_HINT}`);
  const parsed = ModelReplySchema.safeParse(json);
  if (!parsed.success) {
    const declined = z.strictObject({ summary: z.string().trim().min(1).max(500), ops: z.array(StudioOpSchema).max(0) }).safeParse(json);
    if (declined.success) throw new StudioSuggestError("malformed", `${declined.data.summary} ${MANUAL_HINT}`);
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? ` at ${issue.path.map(String).join(".")}` : "";
    throw new StudioSuggestError("malformed", `The assistant's proposal is not a valid Studio edit${where}: ${issue?.message ?? "invalid"}. ${MANUAL_HINT}`);
  }
  return parsed.data;
}

function extractJsonObject(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidates = [text.trim(), fenced?.[1]?.trim() ?? ""];
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) candidates.push(text.slice(start, end + 1));
  for (const c of candidates) {
    if (!c.startsWith("{")) continue;
    try {
      const value = JSON.parse(c) as unknown;
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {
      // try the next candidate
    }
  }
  return undefined;
}

export function checkAnchor(doc: AppDoc, anchor: StudioSuggestAnchor): void {
  if (anchor.kind === "page" && !doc.pages[anchor.pageId]) throw new HelmError("not_found", `Page ${anchor.pageId} is not in this draft.`);
  if (anchor.kind === "component") {
    const page = pageOfComponent(doc, anchor.componentId);
    for (const id of studioAttachedIds(anchor)) {
      if (!doc.components[id] || !page) throw new HelmError("not_found", `Component ${id} is not on a page of this draft.`);
      if (pageOfComponent(doc, id) !== page) throw new HelmError("bad_request", "Select components on the same page.");
    }
  }
}

function anchorLabel(doc: AppDoc, anchor: StudioSuggestAnchor): string {
  if (anchor.kind === "app") return "App";
  if (anchor.kind === "page") return `page "${doc.pages[anchor.pageId]?.name ?? anchor.pageId}"`;
  return `${doc.components[anchor.componentId]?.type ?? "component"} ${anchor.componentId}`;
}

/** Queries a component reads, plus lookups/aggregates joined to them. */
function componentDataQueries(doc: AppDoc, component: StudioComponent): Set<QueryId> {
  const ids = new Set<QueryId>(componentQueryRefs(component));
  for (const [id, q] of Object.entries(doc.queries) as [QueryId, AppDoc["queries"][QueryId]][]) {
    if ((q.kind === "lookup" || q.kind === "aggregate") && ids.has(q.via.parent)) ids.add(id);
  }
  return ids;
}

/**
 * Existing queries a component anchor may change: its own data queries that no
 * other component reads. A shared query (e.g. the page's record, also read by a
 * detail) may stay referenced but not be rewritten or removed.
 */
function ownedQueries(doc: AppDoc, ids: ComponentId[]): { owned: Set<QueryId>; sharedWith: Map<QueryId, string> } {
  const mine = new Set(ids.flatMap((id) => [...componentDataQueries(doc, doc.components[id]!)]));
  const sharedWith = new Map<QueryId, string>();
  for (const [otherId, other] of Object.entries(doc.components)) {
    if (ids.includes(otherId as ComponentId)) continue;
    for (const ref of componentDataQueries(doc, other)) if (mine.has(ref)) sharedWith.set(ref, otherId);
  }
  return { owned: new Set([...mine].filter((id) => !sharedWith.has(id))), sharedWith };
}

/** Refuse ops that rewrite another object by reusing its id. `checkProposalScope` must pass first. */
function checkIdOwnership(doc: AppDoc, anchor: StudioSuggestAnchor, ops: readonly StudioOp[]): { opIndex: number; message: string } | null {
  if (anchor.kind !== "component") return null;
  const { owned, sharedWith } = ownedQueries(doc, studioAttachedIds(anchor));

  const owner = (id: QueryId) => sharedWith.get(id) ?? Object.entries(doc.components).find(([, c]) => componentDataQueries(doc, c).has(id))?.[0];
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] as StudioOp;
    if ((op.op === "upsertQuery" || op.op === "removeQuery") && doc.queries[op.queryId] && !owned.has(op.queryId)) {
      const by = owner(op.queryId);
      return { opIndex: i, message: `The suggestion would change query ${op.queryId}${by ? `, which ${by} also reads` : ", which this component does not own"}.` };
    }
    if (op.op === "updateComponent") {
      const before = new Set(componentQueryRefs(doc.components[op.componentId]!));
      for (const ref of componentQueryRefs(op.component)) {
        const q = doc.queries[ref];
        if (!q || before.has(ref)) continue;
        // Widgets and custom instances can display a list without taking ownership.
        const byOther = owner(ref);
        const sharedList = q.kind === "list" && (op.component.type === "widget" || op.component.type === "custom");
        if ((!sharedList && q.kind !== "get") || q.pageId !== pageOfComponent(doc, anchor.componentId)) {
          return { opIndex: i, message: `The suggestion would take over query ${ref}${byOther ? ` from ${byOther}` : ""}.` };
        }
      }
    }
  }
  return null;
}

/**
 * Grants: a query or batch action may only move to a connection the role is
 * granted, and a new or changed batch action may only call a non-reserved tool
 * the author discovered on that connection. Unchanged existing config passes.
 */
function checkGrants(doc: AppDoc, ops: readonly StudioOp[], ctx: ProposalCheckContext): { opIndex: number; message: string } | null {
  const allowed = new Set(ctx.allowedConnectionIds);
  const toolsOf = (connection: string) => ctx.metadata.find((m) => m.connection === connection)?.tools.map((t) => t.name);
  // Track the virtual state so a later op is compared with what earlier ops left.
  const queries = new Map(Object.entries(doc.queries));
  const components = new Map<string, StudioComponent>(Object.entries(doc.components));
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] as StudioOp;
    if (op.op === "upsertQuery") {
      const prev = queries.get(op.queryId);
      if (!allowed.has(op.query.connection) && (ctx.automatic || prev?.connection !== op.query.connection)) {
        return { opIndex: i, message: `The App Builder is not granted MCP connection "${op.query.connection}".` };
      }
      if (ctx.automatic && prev && prev.connection !== op.query.connection) {
        return { opIndex: i, message: "The edit tried to switch an existing query to a different MCP server. Keep its current connection." };
      }
      if (ctx.automatic && !prev && !ctx.namedConnectionIds?.includes(op.query.connection) && ctx.metadata.filter((m) => m.resources.some((r) => r.resource === op.query.resource)).length > 1) {
        return { opIndex: i, message: `Several MCP servers have ${op.query.resource}. Name the server to use in Chat.` };
      }
      queries.set(op.queryId, op.query);
    }
    if (op.op === "removeQuery") queries.delete(op.queryId);
    if (op.op === "addComponent" || op.op === "updateComponent") {
      const prev = components.get(op.componentId);
      const prevAction = prev?.type === "table" ? prev.batchAction : undefined;
      const next = op.component.type === "table" ? op.component.batchAction : undefined;
      if (ctx.automatic) {
        for (const ref of componentQueryRefs(op.component)) {
          const query = queries.get(ref);
          const existingSample = query?.connection === SAMPLE_CONNECTION && prev && componentQueryRefs(prev).includes(ref);
          if (query && !existingSample && !allowed.has(query.connection)) {
            return { opIndex: i, message: `The App Builder cannot use MCP connection "${query.connection}". Check the agent’s access and try again.` };
          }
        }
      }
      if (next && (!sameActionTarget(prevAction, next) || (ctx.automatic && JSON.stringify(prevAction) !== JSON.stringify(next)))) {
        if (!allowed.has(next.connection)) return { opIndex: i, message: `The App Builder is not granted MCP connection "${next.connection}".` };
        if (STUDIO_RESERVED_TOOLS.includes(next.tool)) return { opIndex: i, message: `${next.tool} cannot be an action.` };
        const tools = toolsOf(next.connection);
        if (!tools) return { opIndex: i, message: `Refresh fields for "${next.connection}" before adding an action, so Studio knows which tools you can use.` };
        if (!tools.includes(next.tool)) return { opIndex: i, message: `"${next.tool}" is not a tool you can use on "${next.connection}".` };
      }
      components.set(op.componentId, op.component);
    }
    if (op.op === "removeComponent") components.delete(op.componentId);
  }
  return null;
}

const sameActionTarget = (a: StudioBatchAction | undefined, b: StudioBatchAction) => !!a && a.connection === b.connection && a.tool === b.tool;

function summarize(doc: AppDoc, modelSummary: string, ops: readonly StudioOp[], issues: readonly StudioIssue[]): string {
  const headline = modelSummary.replace(/\s+/g, " ").trim().slice(0, 300);
  const lines = [...new Set(ops.map((op) => describeStudioOp(doc, op)))];
  const shown = lines.slice(0, MAX_SUMMARY_LINES).map((l) => `- ${l}`);
  if (lines.length > MAX_SUMMARY_LINES) shown.push(`- and ${lines.length - MAX_SUMMARY_LINES} more`);
  const blockers = issues.filter((i) => i.severity === "blocker").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;
  const tail =
    blockers || warnings
      ? `\n${[blockers ? `${blockers} to finish before publishing` : "", warnings ? `${warnings} warning${warnings === 1 ? "" : "s"}` : ""].filter(Boolean).join(", ")}.`
      : "";
  return `${headline}\n${shown.join("\n")}${tail}`.slice(0, 2000);
}

// ---------------------------------------------------------------------------
// Role, grants and context
// ---------------------------------------------------------------------------

/** The App Builder role when one exists, else the default agent. */
export function builderRole(d: HelmDaemon): AgentRole | undefined {
  const builder = d.core.roles.getBySlug(STUDIO_APP_BUILDER_SLUG);
  if (builder) return builder;
  const id = d.core.getDefaultRoleId();
  return id ? d.core.roles.get(id) : undefined;
}

/** Enabled, registered MCP servers the role may use: ids and display names only. */
export function allowedConnections(d: HelmDaemon, role = builderRole(d)): { id: string; name: string }[] {
  if (!role) return [];
  return d.mcpClients
    .list()
    .filter((s) => s.enabled && roleAllowsMcpServer(role, s.id))
    .map((s) => ({ id: s.id, name: s.name || s.id }));
}

/** Keep whole JSON entries. A large resource can still provide a few columns. */
function fitMetadata<T>(items: T[], budget: number, compact?: (item: T) => T): T[] {
  const kept: T[] = [];
  for (const item of items) {
    let value = item;
    let length = JSON.stringify(value).length + 1;
    if (length > budget && compact) {
      value = compact(item);
      length = JSON.stringify(value).length + 1;
    }
    if (length > budget) continue;
    kept.push(value);
    budget -= length;
  }
  return kept;
}

/** Bound metadata so the request stays small. Resources the App uses come first. */
function trimMetadata(doc: AppDoc, meta: StudioConnectionMetadata, budget: number): unknown {
  const used = new Set(Object.values(doc.queries).filter((q) => q.connection === meta.connection).map((q) => q.resource));
  const priority = new Set(STUDIO_RESERVED_TOOLS);
  for (const c of Object.values(doc.components)) {
    if (c.type === "table" && c.batchAction?.connection === meta.connection) priority.add(c.batchAction.tool);
  }
  const tools = [...meta.tools].sort((a, b) => Number(priority.has(b.name)) - Number(priority.has(a.name)))
    .slice(0, 60).map((t) => ({
      name: t.name,
      ...(t.arrayMaxItems ? { arrayMaxItems: t.arrayMaxItems } : {}),
      ...(t.readOnlyHint !== undefined ? { readOnlyHint: t.readOnlyHint } : {}),
    }));
  const includedTools = fitMetadata(tools, budget / 3);
  const remaining = budget - JSON.stringify(includedTools).length;
  const schemas = [...meta.resources].sort((a, b) => Number(used.has(b.resource)) - Number(used.has(a.resource)))
    .slice(0, MAX_RESOURCES_PER_CONNECTION).map((r) => ({
      resource: r.resource,
      ...(r.stripeListTool && { stripeListTool: r.stripeListTool }),
      columns: r.columns.slice(0, MAX_COLUMNS_PER_RESOURCE).map((c) => (c.type ? `${c.name}:${c.type}` : c.name)),
      ...(r.enums && Object.keys(r.enums).length
        ? { enums: Object.fromEntries(Object.entries(r.enums).slice(0, 30).map(([k, v]) => [k, v.slice(0, MAX_ENUM_VALUES)])) }
        : {}),
      ...(r.includes.length ? { includes: r.includes } : {}),
      ...(r.scopes.length ? { scopes: r.scopes } : {}),
      ...(r.extraFields.length ? { extraFields: r.extraFields } : {}),
    }));
  const resources = fitMetadata(schemas, remaining, (r) => ({ resource: r.resource, columns: r.columns.slice(0, 60) }));
  return {
    connection: meta.connection, tools: includedTools, resources,
    ...(meta.resources.length > resources.length ? { moreResources: meta.resources.length - resources.length } : {}),
  };
}

function anchorContext(doc: AppDoc, anchor: StudioSuggestAnchor): Record<string, unknown> {
  if (anchor.kind === "app") return { kind: "app", mayChange: "anything in this App" };
  if (anchor.kind === "page") {
    const page = doc.pages[anchor.pageId];
    return {
      kind: "page",
      pageId: anchor.pageId,
      pageName: page?.name,
      mayChange: "components on this page and their unshared definitions, queries on this page, and this page's name/params/returnTo (updatePage)",
      components: page?.components ?? [],
      queries: Object.entries(doc.queries).filter(([, q]) => q.pageId === anchor.pageId).map(([id]) => id),
    };
  }
  const pageId = pageOfComponent(doc, anchor.componentId);
  const { owned, sharedWith } = ownedQueries(doc, studioAttachedIds(anchor));
  return {
    kind: "component",
    componentId: anchor.componentId,
    pageId,
    pageName: pageId ? doc.pages[pageId]?.name : undefined,
    component: doc.components[anchor.componentId],
    ...(anchor.additionalComponentIds?.length && {
      selectedComponents: studioAttachedIds(anchor).map((id) => ({ id, component: doc.components[id] })),
    }),
    mayChange: anchor.additionalComponentIds?.length
      ? "only selectedComponents (updateComponent by id), their unshared definitions, ownedQueries and new queries on this page they read"
      : "this component (updateComponent with its id), its unshared custom definition or a new definition for it, the queries in ownedQueries and new queries on its page that it reads",
    ownedQueries: [...owned],
    readOnlyQueries: [...sharedWith.keys()],
    otherComponentsOnPage: (pageId ? doc.pages[pageId]?.components ?? [] : [])
      .filter((id) => !studioAttachedIds(anchor).includes(id))
      .map((id) => ({ id, type: doc.components[id]?.type })),
  };
}

function buildUserMessage(input: {
  doc: AppDoc;
  anchor: StudioSuggestAnchor;
  prompt: string;
  connections: { id: string; name: string }[];
  metadata: readonly StudioConnectionMetadata[];
  freshIds: { page: string[]; component: string[]; query: string[]; definition: string[] };
  previous?: readonly StudioAskTurn[];
}): string {
  const { doc } = input;
  const links = analyzeAppLinks(doc);
  const validation = validateApp(doc, { metadata: input.metadata });
  const context = {
    app: doc,
    previous: input.previous?.map((t) => ({ anchor: t.anchor, prompt: t.prompt.slice(0, 800), status: t.status, summary: t.summary, revision: t.revision })),
    anchor: anchorContext(doc, input.anchor),
    pages: Object.entries(doc.pages).map(([id, p]) => ({
      id,
      name: p.name,
      home: id === doc.homePageId,
      reachableFromHome: links.reachablePageIds.includes(id as AppDoc["homePageId"]),
      ...(p.params ? { params: p.params } : {}),
      ...(p.returnTo ? { returnTo: p.returnTo } : {}),
    })),
    connections: input.connections,
    metadata: input.metadata.map((m) => trimMetadata(doc, m, Math.floor(MAX_METADATA_CHARS / input.metadata.length))),
    connectionsWithoutMetadata: input.connections.filter((c) => !input.metadata.some((m) => m.connection === c.id)).map((c) => c.id),
    currentIssues: validation.issues.slice(0, MAX_CONTEXT_ISSUES).map((i) => ({ severity: i.severity, code: i.code, message: i.message, path: i.path })),
    freshIds: input.freshIds,
  };
  return [
    "Design context (JSON). It holds no live data.",
    "```json",
    JSON.stringify(context),
    "```",
    "",
    "The author's request:",
    input.prompt,
    "",
    "Reply with only the JSON object described in your instructions.",
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Instructions
// ---------------------------------------------------------------------------

const L = STUDIO_LIMITS;
const SYSTEM_PROMPT = `You are Helm's App Builder. You edit one Helm Studio App, a declarative JSON document, using typed ops. You never run tools, never fetch data and never see live rows. A validated edit may automatically save the draft. Never publish. context.previous contains recent messages from this page, each with its own anchor. Use them only to interpret follow-ups. "This" refers to the current context.anchor. Only that current anchor authorizes edits. Failed requests did not change the App.

Reply with exactly one JSON object and nothing else:
{"summary": "<one or two plain sentences on what changes>", "ops": [<one or more ops>]}

# The App document
- pages: { [pageId]: { name, params?: { [name]: { type: "string"|"number"|"id", required?: boolean } }, components: componentId[] (in order), returnTo?: pageId } }. homePageId is the Home page. Home cannot require params.
- components: { [componentId]: one of
  - { type: "text", text }
  - { type: "link", label, link }
  - { type: "filters", fields: [{ key, label, input: "text"|"number"|"date"|"select", options?: [{ label, value }] }] } (select needs options; at most ${L.maxFilterInputs} fields)
  - { type: "detail", query?: <get query id>, titleField?, fields: [{ label, field, format?, link? }] }
  - { type: "table", title?, query?: <list query id>, columns: [{ label, field, from?: <lookup/aggregate query id>, format?, sortable?, link? }], rowIdField? (default "id"), rowLink?, rowButtons?: [{ label, link }] (max ${L.maxRowButtons}), selection?: { when?: [{ field, op: "eq"|"neq"|"in"|"not_in"|"is_null"|"not_null", value? }] }, batchAction?, emptyText? }
  }
  format is "text"|"number"|"date"|"datetime"|"badge"|"mono". At most ${L.maxComponentsPerPage} components per page and ${L.maxColumns} columns per table.
- queries: { [queryId]: one of (all have pageId, connection, resource)
  - { kind: "list", scopes?, filters?, fields?, includes?, sort?: { field, dir: "asc"|"desc" }, pageSize? (1-${L.maxPageSize}) } -> ${STUDIO_READ_TOOLS.list}, one-based paging with hasMore
  - Resources with stripeListTool use kind "list" with pageSize and optional fields only. Show recent rows in server order, no filters, sorting, sortable columns, actions or paging. Monetary amounts are in minor currency units.
  - { kind: "lookup", via: { parent: <list query id>, parentField, field }, scopes?, filters?, fields?, includes? } -> one ${STUDIO_READ_TOOLS.lookup} for the parent's visible rows, joined where row[field] == parentRow[parentField]
  - { kind: "aggregate", via: { parent, parentField, field }, scopes?, filters?, metrics: ["count" | "sum:<field>" | "avg:<field>" | "min:<field>" | "max:<field>"] } -> one grouped ${STUDIO_READ_TOOLS.aggregate}
  - { kind: "get", id: { const: <id> } | { param: <page param> }, includes? } -> ${STUDIO_READ_TOOLS.get}
  }
  filters: [{ field, op: "eq"|"neq"|"in"|"gt"|"gte"|"lt"|"lte"|"ilike"|"is_null", value }]. A query value is { const: scalar | scalar[] } or { param: <page param> } or { input: <filters group or standalone input widget id on the same page>, key: <its field key> }. Queries never read row values. Data from one query reaches another through a lookup/aggregate "via" join. is_null takes { const: true|false }.
${studioCatalogPrompt()}
- Field paths are "col", "include.col" or "json_col.key". When a list or lookup sets "fields", every column/condition/link that reads a row must use a loaded field (or an included resource's field). A column with "from" reads the joined query's row (for an aggregate: the metric key such as "count", or the group key).
- Links: { kind: "page", pageId, params?: { [name]: value } } | { kind: "app", appId, pageId?, params? } | { kind: "site", siteId } | { kind: "mailto" } | { kind: "tel" }. Link param values are { const } | { param } | { row: <field path> } (row only on a table column, rowLink, rowButtons, detail field or a list/cards/kanban/map widget's row link). mailto/tel only on a table column or detail field. A link to a page must pass all its required params. Give each linked page returnTo so it shows a Back control.
- batchAction (tables only): { label, connection, tool, input: { [arg]: { const } | { param } | { selection: true } }, maxSelected? (<= ${L.maxSelection}), record?: <get query on the page>, window?: { field, fromMinutes?, toMinutes? }, confirm: { title, message?, confirmLabel? }, tone?: "neutral"|"accent"|"danger" }. Exactly one input arg holds { selection: true }; the table needs "selection". tool must be one of the connection's metadata tools and never a record read, schema discovery or Stripe list tool. Confirm text may use {count} and {record.<field>} (needs record). Never add a write action unless the author asks for it.

# Ops
- { "op": "setApp", name?, description? (null clears) }
- { "op": "addPage", pageId, name, params?, returnTo? }
- { "op": "updatePage", pageId, name?, params? (replaces all; null clears), returnTo? (null clears) }
- { "op": "removePage", pageId }   (not Home)
- { "op": "setHome", pageId }
- { "op": "addComponent", pageId, componentId, component, index? }
- { "op": "updateComponent", componentId, component }   (replaces the whole component: repeat every property you keep)
- { "op": "moveComponent", componentId, index }
- { "op": "removeComponent", componentId }   (queries nothing else reads are dropped with it)
- { "op": "upsertDefinition", definitionId, definition }   (before a component that uses it)
- { "op": "removeDefinition", definitionId }   (App scope, after detaching all instances)
- { "op": "upsertQuery", queryId, query }   (creates or replaces; a query never moves between pages)
- { "op": "removeQuery", queryId }   (only once nothing reads it)
Ops apply in order. Create a query before the component that reads it.

# Rules
- Stay inside context.anchor.mayChange. Never edit, take over or remove anything outside it, and never reuse an existing id for something new. For new pages, components, queries and definitions use ids from context.freshIds, each at most once.
- Only use connections listed in context.connections. Each query has its own connection. A page can combine data from multiple servers. Keep existing query connections intact and create separate queries for additional sources. When context.metadata covers a connection, use only its resources, fields, includes, scopes and tools; never invent fields. Without metadata, prefer fields already used in the App and say in the summary that the author should refresh fields.
- At most ${L.pageCallBudget} queries per page. A table reads one list query and no two tables share one. Lookups and aggregates join a list query on the same page (one level, no chains). Sort and sortable columns only on the resource's own (non-dotted) fields; joined columns are never sortable.
- Work for blank Apps too: a useful page is usually filters + table bound to a list query, with lookups or aggregates for related names and counts and a row link to a detail page (params { id }, a get query on { param: "id" }, returnTo the list page).
- Keep the proposal minimal and focused on the request. Write labels in plain language.
- If the request cannot be done within these rules, reply with an empty ops array and explain what information or access the author needs. Never substitute an unrelated edit.`;

// ---------------------------------------------------------------------------
// The one bounded model request
// ---------------------------------------------------------------------------

/** One completion through the owner's configured routing. Never exposes tools. */
async function completeOnce(d: HelmDaemon, config: ModelConfig, system: string, user: string, signal?: AbortSignal): Promise<string> {
  const timeout = AbortSignal.timeout(STUDIO_SUGGEST_TIMEOUT_MS);
  const bound = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const trace = currentStudioTrace();
  trace?.configure({ provider: config.provider, model: config.model, harness: config.provider === "acp" ? config.acpPreset ?? config.acpCommand ?? "acp" : `direct-api:${config.provider}` });
  try {
    if (config.provider === "acp") return await completeViaBareAcp(config, `${system}\n\n${user}`, bound);
    trace?.phase("waiting_llm");
    const res = await d.llm.complete({
      config,
      system,
      messages: [{ role: "user", content: [{ type: "text", text: user }] }],
      tools: [],
      signal: bound,
      onTextDelta: (delta) => trace?.chars(delta.length),
    });
    if (res.stopReason === "max_tokens") throw new StudioSuggestError("malformed", `The assistant's reply was cut off. Try a smaller request. ${MANUAL_HINT}`);
    if (res.stopReason === "refusal") throw new StudioSuggestError("malformed", `The assistant declined this request. ${MANUAL_HINT}`);
    return res.content.map((b) => (b.type === "text" ? b.text : "")).join("");
  } catch (e) {
    if (e instanceof StudioSuggestError) throw e;
    if (signal?.aborted) throw new StudioSuggestError("model_unavailable", `Suggestion cancelled. ${MANUAL_HINT}`);
    trace?.error(timeout.aborted ? new Error(`timed out after ${STUDIO_SUGGEST_TIMEOUT_MS}ms (last error: ${errorMessage(e)})`) : e);
    if (timeout.aborted) throw new StudioSuggestError("model_unavailable", `The assistant took too long to answer. ${MANUAL_HINT}`);
    const detail = e instanceof LlmError ? e.message : errorMessage(e);
    d.logger.warn("studio suggest: model request failed", { area: "studio", provider: config.provider, model: config.model, phase: trace?.trace.phase, error: detail });
    throw new StudioSuggestError("model_unavailable", `App Builder suggestions are unavailable (${detail.slice(0, 300)}). ${MANUAL_HINT}`);
  }
}

/**
 * A single prompt to a bare ACP session: no MCP servers, an empty working
 * directory, secrets stripped from the environment, every permission, fs and
 * terminal request refused, and the session torn down on the first tool call.
 */
async function completeViaBareAcp(config: ModelConfig, prompt: string, signal: AbortSignal): Promise<string> {
  const env: Env = { ...process.env };
  for (const k of Object.keys(env)) if (/^HELM_.*(TOKEN|SECRET|KEY)/.test(k)) delete env[k];
  const cwd = mkdtempSync(join(tmpdir(), "helm-studio-suggest-"));
  let proc: AcpProcess | undefined;
  let sessionId: string | undefined;
  let text = "";
  let toolUse: string | undefined;
  const trace = currentStudioTrace();
  try {
    trace?.phase("launching_acp");
    const launch = resolveAcpLaunch({ ...config, acpCwd: cwd }, env);
    trace?.configure({ harness: launch.label });
    let rejectToolUse: (e: Error) => void = () => {};
    const toolUseSeen = new Promise<never>((_, reject) => {
      rejectToolUse = reject;
    });
    toolUseSeen.catch(() => {});
    proc = new AcpProcess({
      command: launch.command,
      args: launch.args,
      cwd: launch.cwd,
      env,
      handlers: {
        request: async (method, params) => {
          if (method === "session/request_permission") {
            const p = params as AcpRequestPermissionParams;
            const reject = (p.options ?? []).find((o) => o.kind === "reject_once") ?? (p.options ?? []).find((o) => o.kind === "reject_always");
            return reject ? { outcome: { outcome: "selected", optionId: reject.optionId } } : { outcome: { outcome: "cancelled" } };
          }
          throw new AcpRpcError(ACP_ERRORS.methodNotFound, `Helm App Builder suggestions have no tools (${method} rejected)`);
        },
        notification: (method, params) => {
          if (method !== "session/update") return;
          const n = params as { sessionId?: string; update?: { sessionUpdate?: string; kind?: string; title?: string; content?: { type?: string; text?: string } } };
          if (!sessionId || n.sessionId !== sessionId) return;
          const u = n.update;
          if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") {
            text += u.content.text ?? "";
            trace?.chars(u.content.text?.length ?? 0);
          }
          if (u?.sessionUpdate === "tool_call" && u.kind !== "think" && !toolUse) {
            toolUse = u.title || u.kind || "a tool";
            trace?.rejectedToolUse(toolUse);
            rejectToolUse(new Error(`the agent tried to use a tool (${toolUse}); suggestions run without tools`));
          }
        },
      },
    });
    const live = proc;
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new Error("aborted"));
      signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
    });
    aborted.catch(() => {});
    const race = <T>(p: Promise<T>) => Promise.race([p, aborted, toolUseSeen]);
    trace?.phase("initializing_acp");
    await race(acp.initialize(live, HELMD_VERSION, 60_000));
    trace?.phase("creating_session");
    let session;
    try {
      session = await race(acp.newSession(live, launch.cwd, [], 60_000));
    } catch (e) {
      if (e instanceof AcpRpcError && e.code === ACP_ERRORS.authRequired) throw new Error(`${launch.label} needs you to sign in first`);
      throw e;
    }
    if (!session?.sessionId) throw new Error(`${launch.label} returned no session`);
    sessionId = session.sessionId;
    await race(applyAcpModel(live, session.sessionId, session.configOptions ?? undefined, session.models !== undefined, config));
    trace?.phase("prompting_acp");
    await race(acp.prompt(live, session.sessionId, [{ type: "text", text: prompt }]));
    return text;
  } finally {
    if (proc && sessionId && proc.alive) {
      try {
        void Promise.resolve(acp.cancel(proc, sessionId)).catch(() => {});
      } catch {
        // already gone
      }
    }
    proc?.kill();
    rmSync(cwd, { recursive: true, force: true });
  }
}

async function applyAcpModel(proc: AcpProcess, sessionId: string, options: AcpConfigOption[] | undefined, hasModels: boolean, config: ModelConfig): Promise<void> {
  const values = (o: AcpConfigOption): string[] => (o.options ?? []).flatMap((x) => ("value" in x ? [x.value] : (x.options ?? []).map((y) => y.value)));
  try {
    if (config.model && config.model !== ACP_DEFAULT_MODEL) {
      const opt = options?.find((o) => o.category === "model");
      if (opt) await acp.setConfigOption(proc, sessionId, opt.id, config.model);
      else if (hasModels) await acp.setModel(proc, sessionId, config.model);
    }
  } catch {
    // Keep the harness's own model.
  }
  try {
    const opt = options?.find((o) => o.category === "thought_level");
    if (opt && config.effort && values(opt).includes(config.effort)) await acp.setConfigOption(proc, sessionId, opt.id, config.effort);
  } catch {
    // Keep the harness's own effort.
  }
}
