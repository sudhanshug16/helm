import { z } from "zod";
import {
  type AppDoc,
  AppDocSchema,
  type ComponentId,
  ComponentIdSchema,
  type DefinitionId,
  DefinitionIdSchema,
  type PageId,
  PageIdSchema,
  type QueryId,
  QueryIdSchema,
  STUDIO_LIMITS,
  StudioComponentSchema,
  StudioDefinitionSchema,
  type StudioIssue,
  StudioNameSchema,
  StudioPageParamSchema,
  StudioQuerySchema,
  studioQueryFilters,
} from "./apps";
import { studioCatalogType, studioInputKeys } from "./apps-catalog";
import {
  componentLinks,
  componentQueryRefs,
  localLinkTarget,
  pageOfComponent,
  type StudioValidateContext,
  type StudioValidation,
  validateApp,
} from "./apps-validate";

/**
 * Typed author edits. Studio's editor and the optional assistant both change an
 * App only through these ops, batched in a `StudioEdit` that carries the draft
 * revision it was made against. Applying is pure and deterministic, so the same
 * op log always yields byte-identical documents.
 *
 * Cascades keep the document free of dangling references:
 * - `removeComponent` / `updateComponent` drop queries the component no longer
 *   reads once nothing else reads them (joined queries go with their parent);
 *   removing or narrowing an input drops query filters that read it.
 * - `removePage` drops the page's components and queries and strips local links
 *   and Back targets pointing at it. Home cannot be removed.
 * - `removeQuery` is refused while a component or joined query still reads it.
 *
 * Undo is History: restore a stored revision (`studio.restore`), which saves it
 * as a new draft revision.
 */

const pageName = z.string().trim().min(1).max(80);
const pageParams = z.record(StudioNameSchema, StudioPageParamSchema);
const index = z.number().int().nonnegative();

export const StudioOpSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("setApp"),
    name: z.string().trim().min(1).max(120).optional(),
    /** `null` clears it. */
    description: z.string().max(500).nullable().optional(),
  }),
  z.strictObject({ op: z.literal("addPage"), pageId: PageIdSchema, name: pageName, params: pageParams.optional(), returnTo: PageIdSchema.optional() }),
  z.strictObject({
    op: z.literal("updatePage"),
    pageId: PageIdSchema,
    name: pageName.optional(),
    /** Replaces all params; `null` clears them. */
    params: pageParams.nullable().optional(),
    returnTo: PageIdSchema.nullable().optional(),
  }),
  z.strictObject({ op: z.literal("removePage"), pageId: PageIdSchema }),
  z.strictObject({ op: z.literal("setHome"), pageId: PageIdSchema }),
  z.strictObject({
    op: z.literal("addComponent"),
    pageId: PageIdSchema,
    componentId: ComponentIdSchema,
    component: StudioComponentSchema,
    /** Position in the page; omitted or past the end appends. */
    index: index.optional(),
  }),
  /** Replaces one component's whole config (a narrow, single-component patch). */
  z.strictObject({ op: z.literal("updateComponent"), componentId: ComponentIdSchema, component: StudioComponentSchema }),
  z.strictObject({ op: z.literal("moveComponent"), componentId: ComponentIdSchema, index }),
  z.strictObject({ op: z.literal("removeComponent"), componentId: ComponentIdSchema }),
  z.strictObject({ op: z.literal("upsertDefinition"), definitionId: DefinitionIdSchema, definition: StudioDefinitionSchema }),
  z.strictObject({ op: z.literal("removeDefinition"), definitionId: DefinitionIdSchema }),
  /** Creates or replaces a query. A query never moves between pages. */
  z.strictObject({ op: z.literal("upsertQuery"), queryId: QueryIdSchema, query: StudioQuerySchema }),
  z.strictObject({ op: z.literal("removeQuery"), queryId: QueryIdSchema }),
]);
export type StudioOp = z.infer<typeof StudioOpSchema>;
export type StudioOpKind = StudioOp["op"];

export const STUDIO_MAX_OPS_PER_EDIT = 200;

/** A batch of ops made against draft `baseRevision`. Accepted atomically or not at all. */
export const StudioEditSchema = z.strictObject({
  baseRevision: z.number().int().nonnegative(),
  ops: z.array(StudioOpSchema).min(1).max(STUDIO_MAX_OPS_PER_EDIT),
});
export type StudioEdit = z.infer<typeof StudioEditSchema>;

export type StudioApplyResult = { ok: true; doc: AppDoc } | { ok: false; opIndex: number; message: string };

/**
 * Apply ops in order to a copy of `doc`. Does not check or bump the revision
 * and does not validate the result (use for local previews and for replaying
 * pending ops onto a newer draft). Fails on the first op that cannot apply.
 */
export function applyStudioOps(doc: AppDoc, ops: readonly StudioOp[]): StudioApplyResult {
  const next = structuredClone(doc);
  for (let i = 0; i < ops.length; i++) {
    // Clone the op so the document never aliases caller-owned objects.
    const error = applyOne(next, structuredClone(ops[i] as StudioOp));
    if (error) return { ok: false, opIndex: i, message: error };
  }
  return { ok: true, doc: next };
}

export type StudioEditResult =
  | { ok: true; doc: AppDoc; validation: StudioValidation }
  | { ok: false; reason: "stale_revision"; currentRevision: number; message: string }
  | { ok: false; reason: "op_failed"; opIndex: number; message: string }
  | { ok: false; reason: "invalid"; issues: StudioIssue[]; message: string };

/**
 * The save path: refuse a stale base, apply the ops, re-check the schema, and
 * refuse a result with `error` issues. Drafts may keep `blocker` issues. On
 * success the returned doc's revision is `baseRevision + 1`.
 */
export function applyStudioEdit(doc: AppDoc, edit: StudioEdit, ctx: StudioValidateContext = {}): StudioEditResult {
  if (edit.baseRevision !== doc.revision) {
    return {
      ok: false,
      reason: "stale_revision",
      currentRevision: doc.revision,
      message: `Draft is at revision ${doc.revision}; this edit was made against ${edit.baseRevision}.`,
    };
  }
  const applied = applyStudioOps(doc, edit.ops);
  if (!applied.ok) return { ok: false, reason: "op_failed", opIndex: applied.opIndex, message: applied.message };
  const parsed = AppDocSchema.safeParse({ ...applied.doc, revision: doc.revision + 1 });
  if (!parsed.success) {
    const issues: StudioIssue[] = parsed.error.issues.map((issue) => ({
      severity: "error",
      code: "schema",
      message: issue.message,
      path: issue.path.map(String).join("."),
    }));
    return { ok: false, reason: "invalid", issues, message: issues[0]?.message ?? "Invalid document." };
  }
  const validation = validateApp(parsed.data, ctx);
  if (!validation.saveable) {
    const issues = validation.issues.filter((i) => i.severity === "error");
    return { ok: false, reason: "invalid", issues, message: issues[0]?.message ?? "Invalid document." };
  }
  return { ok: true, doc: parsed.data, validation };
}

// ---------------------------------------------------------------------------
// Op application
// ---------------------------------------------------------------------------

function applyOne(doc: AppDoc, op: StudioOp): string | null {
  switch (op.op) {
    case "setApp":
      if (op.name !== undefined) doc.name = op.name;
      if (op.description === null) delete doc.description;
      else if (op.description !== undefined) doc.description = op.description;
      return null;
    case "addPage":
      if (doc.pages[op.pageId]) return `Page ${op.pageId} already exists.`;
      doc.pages[op.pageId] = {
        name: op.name,
        ...(op.params ? { params: op.params } : {}),
        components: [],
        ...(op.returnTo ? { returnTo: op.returnTo } : {}),
      };
      return null;
    case "updatePage": {
      const page = doc.pages[op.pageId];
      if (!page) return `Page ${op.pageId} does not exist.`;
      if (op.name !== undefined) page.name = op.name;
      if (op.params === null) delete page.params;
      else if (op.params !== undefined) page.params = op.params;
      if (op.returnTo === null) delete page.returnTo;
      else if (op.returnTo !== undefined) page.returnTo = op.returnTo;
      return null;
    }
    case "removePage":
      if (!doc.pages[op.pageId]) return `Page ${op.pageId} does not exist.`;
      if (op.pageId === doc.homePageId) return "Home cannot be removed; make another page Home first.";
      removePage(doc, op.pageId);
      return null;
    case "setHome":
      if (!doc.pages[op.pageId]) return `Page ${op.pageId} does not exist.`;
      doc.homePageId = op.pageId;
      return null;
    case "addComponent": {
      const page = doc.pages[op.pageId];
      if (!page) return `Page ${op.pageId} does not exist.`;
      if (doc.components[op.componentId]) return `Component ${op.componentId} already exists.`;
      doc.components[op.componentId] = op.component;
      page.components.splice(Math.min(op.index ?? page.components.length, page.components.length), 0, op.componentId);
      return null;
    }
    case "updateComponent": {
      const before = doc.components[op.componentId];
      if (!before) return `Component ${op.componentId} does not exist.`;
      doc.components[op.componentId] = op.component;
      if (studioInputKeys(before).length) dropInputFilters(doc, op.componentId, new Set(studioInputKeys(op.component)));
      pruneQueries(doc, componentQueryRefs(before));
      return null;
    }
    case "moveComponent": {
      const pageId = pageOfComponent(doc, op.componentId);
      const page = pageId ? doc.pages[pageId] : undefined;
      if (!page) return `Component ${op.componentId} is not on a page.`;
      page.components = page.components.filter((id) => id !== op.componentId);
      page.components.splice(Math.min(op.index, page.components.length), 0, op.componentId);
      return null;
    }
    case "removeComponent": {
      const component = doc.components[op.componentId];
      if (!component) return `Component ${op.componentId} does not exist.`;
      delete doc.components[op.componentId];
      for (const page of Object.values(doc.pages)) page.components = page.components.filter((id) => id !== op.componentId);
      if (studioInputKeys(component).length) dropInputFilters(doc, op.componentId, new Set());
      pruneQueries(doc, componentQueryRefs(component));
      return null;
    }
    case "upsertDefinition":
      (doc.definitions ??= {})[op.definitionId] = op.definition;
      return null;
    case "removeDefinition": {
      if (!doc.definitions?.[op.definitionId]) return `Definition ${op.definitionId} does not exist.`;
      const instances = definitionInstances(doc, op.definitionId);
      if (instances.length) return `Definition ${op.definitionId} is still used by ${instances.join(", ")}.`;
      delete doc.definitions[op.definitionId];
      return null;
    }
    case "upsertQuery": {
      const existing = doc.queries[op.queryId];
      if (!doc.pages[op.query.pageId]) return `Page ${op.query.pageId} does not exist.`;
      if (existing && existing.pageId !== op.query.pageId) return `Query ${op.queryId} cannot move to another page.`;
      doc.queries[op.queryId] = op.query;
      return null;
    }
    case "removeQuery": {
      if (!doc.queries[op.queryId]) return `Query ${op.queryId} does not exist.`;
      const readers = queryReaders(doc, op.queryId);
      if (readers.length > 0) return `Query ${op.queryId} is still read by ${readers.join(", ")}.`;
      delete doc.queries[op.queryId];
      return null;
    }
  }
}

/** Page placement is independent of definition ownership. */
function definitionInstances(doc: AppDoc, definitionId: DefinitionId): ComponentId[] {
  return (Object.keys(doc.components) as ComponentId[]).filter((id) => {
    const c = doc.components[id];
    return c?.type === "custom" && c.definitionId === definitionId;
  });
}

/** Components and joined queries that read a query. */
function queryReaders(doc: AppDoc, queryId: QueryId): string[] {
  const readers: string[] = [];
  for (const [id, component] of Object.entries(doc.components)) if (componentQueryRefs(component).includes(queryId)) readers.push(id);
  for (const [id, q] of Object.entries(doc.queries)) if ((q.kind === "lookup" || q.kind === "aggregate") && q.via.parent === queryId) readers.push(id);
  return readers;
}

/** Delete candidate queries nothing reads any more; joined queries release their parent. */
function pruneQueries(doc: AppDoc, candidates: readonly QueryId[]): void {
  const pending = new Set(candidates);
  let changed = true;
  while (changed) {
    changed = false;
    for (const queryId of [...pending]) {
      const q = doc.queries[queryId];
      if (!q) {
        pending.delete(queryId);
        continue;
      }
      if (queryReaders(doc, queryId).length > 0) continue;
      delete doc.queries[queryId];
      pending.delete(queryId);
      if (q.kind === "lookup" || q.kind === "aggregate") pending.add(q.via.parent);
      changed = true;
    }
  }
}

/** Drop query filters reading `inputId` unless their key is in `keepKeys`. */
function dropInputFilters(doc: AppDoc, inputId: ComponentId, keepKeys: ReadonlySet<string>): void {
  for (const q of Object.values(doc.queries)) {
    if (q.kind === "get" || !q.filters) continue;
    const kept = q.filters.filter((f) => !("input" in f.value && f.value.input === inputId && !keepKeys.has(f.value.key)));
    if (kept.length === q.filters.length) continue;
    if (kept.length > 0) q.filters = kept;
    else delete q.filters;
  }
}

function removePage(doc: AppDoc, pageId: PageId): void {
  for (const componentId of doc.pages[pageId]?.components ?? []) delete doc.components[componentId];
  for (const [queryId, q] of Object.entries(doc.queries) as [QueryId, AppDoc["queries"][QueryId]][]) {
    if (q.pageId === pageId) delete doc.queries[queryId];
  }
  delete doc.pages[pageId];
  const targets = (link: Parameters<typeof localLinkTarget>[1]) => localLinkTarget(doc, link) === pageId;
  for (const page of Object.values(doc.pages)) {
    if (page.returnTo === pageId) delete page.returnTo;
    for (const componentId of [...page.components]) {
      const component = doc.components[componentId];
      if (!component || !componentLinks(component).some((site) => targets(site.link))) continue;
      if (component.type === "link") {
        delete doc.components[componentId];
        page.components = page.components.filter((id) => id !== componentId);
      } else if (component.type === "widget" && "link" in component) {
        delete component.link;
      } else if (component.type === "detail") {
        for (const field of component.fields) if (field.link && targets(field.link)) delete field.link;
      } else if (component.type === "table") {
        for (const column of component.columns) if (column.link && targets(column.link)) delete column.link;
        if (component.rowLink && targets(component.rowLink)) delete component.rowLink;
        if (component.rowButtons) {
          component.rowButtons = component.rowButtons.filter((b) => !targets(b.link));
          if (component.rowButtons.length === 0) delete component.rowButtons;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Assistant proposals: anchors and scope
// ---------------------------------------------------------------------------

/** What a suggestion may touch: the whole App, one page, or selected components on one page and their queries. */
export const StudioSuggestAnchorSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("app") }),
  z.strictObject({ kind: z.literal("page"), pageId: PageIdSchema }),
  z.strictObject({
    kind: z.literal("component"), componentId: ComponentIdSchema,
    additionalComponentIds: z.array(ComponentIdSchema).max(STUDIO_LIMITS.maxComponentsPerPage - 1).optional(),
  }).refine((a) => new Set([a.componentId, ...(a.additionalComponentIds ?? [])]).size === 1 + (a.additionalComponentIds?.length ?? 0), "Duplicate component"),
]);
export type StudioSuggestAnchor = z.infer<typeof StudioSuggestAnchorSchema>;

export function studioAttachedIds(anchor: StudioSuggestAnchor): ComponentId[] {
  return anchor.kind === "component" ? [anchor.componentId, ...(anchor.additionalComponentIds ?? [])] : [];
}

export type StudioScopeCheck = { ok: boolean; outOfScope: { opIndex: number; message: string }[] };

/**
 * Check that proposed ops stay inside their anchor. A component anchor allows
 * updating that component and upserting/removing the queries it reads before or
 * after the change (plus queries joined to those); a page anchor allows
 * component and query ops on that page and renaming it.
 */
export function checkProposalScope(doc: AppDoc, anchor: StudioSuggestAnchor, ops: readonly StudioOp[]): StudioScopeCheck {
  const outOfScope: StudioScopeCheck["outOfScope"] = [];
  if (anchor.kind === "app") return { ok: true, outOfScope };
  const reject = (opIndex: number, message: string) => outOfScope.push({ opIndex, message });

  // Shared definitions have app-wide effects. Narrow anchors can edit the
  // definition of their sole instance or create one for an in-scope instance.
  const selected = studioAttachedIds(anchor);
  const inScope = (id: ComponentId) => anchor.kind === "component"
    ? selected.includes(id)
    : doc.pages[anchor.pageId]?.components.includes(id) ?? false;
  const assigned = new Map<ComponentId, DefinitionId>();
  for (const op of ops) {
    if (op.op === "removeComponent") assigned.delete(op.componentId);
    if (op.op === "addComponent" || op.op === "updateComponent") {
      const allowed = op.op === "addComponent" ? anchor.kind === "page" && anchor.pageId === op.pageId : inScope(op.componentId);
      if (allowed && op.component.type === "custom") assigned.set(op.componentId, op.component.definitionId);
      else assigned.delete(op.componentId);
    }
  }
  const canDefine = (id: DefinitionId) => {
    if (!doc.definitions?.[id]) return [...assigned.values()].includes(id);
    const instances = definitionInstances(doc, id);
    return instances.length === 1 && inScope(instances[0]!);
  };

  if (anchor.kind === "page") {
    ops.forEach((op, i) => {
      if (op.op === "upsertDefinition" && canDefine(op.definitionId)) return;
      if (op.op === "addComponent" && op.pageId === anchor.pageId) return;
      if ((op.op === "updateComponent" || op.op === "moveComponent" || op.op === "removeComponent") && inScope(op.componentId)) return;
      if (op.op === "upsertQuery" && op.query.pageId === anchor.pageId) return;
      if (op.op === "removeQuery" && doc.queries[op.queryId]?.pageId === anchor.pageId) return;
      if (op.op === "updatePage" && op.pageId === anchor.pageId) return;
      reject(i, `${op.op} is outside page ${anchor.pageId}.`);
    });
    return { ok: outOfScope.length === 0, outOfScope };
  }

  const pageId = pageOfComponent(doc, anchor.componentId);
  if (!pageId || selected.some((id) => pageOfComponent(doc, id) !== pageId)) {
    return { ok: false, outOfScope: [{ opIndex: 0, message: "Select components on the same page." }] };
  }
  // Narrowing an input cascades to the queries consuming its keys. Only a
  // page or app edit may change those other components' filters.
  const consumed = new Map<ComponentId, Set<string>>();
  for (const query of Object.values(doc.queries)) {
    for (const { value } of studioQueryFilters(query)) {
      if ("input" in value && inScope(value.input)) {
        const keys = consumed.get(value.input) ?? new Set<string>();
        consumed.set(value.input, keys.add(value.key));
      }
    }
  }
  const allowed = new Set<QueryId>(selected.flatMap((id) => componentQueryRefs(doc.components[id]!)));
  for (const op of ops) {
    if (op.op === "updateComponent" && inScope(op.componentId)) for (const ref of componentQueryRefs(op.component)) allowed.add(ref);
  }
  // Joined queries of an allowed parent are part of the component's data.
  for (const op of ops) {
    if (op.op === "upsertQuery" && (op.query.kind === "lookup" || op.query.kind === "aggregate") && allowed.has(op.query.via.parent)) allowed.add(op.queryId);
  }
  ops.forEach((op, i) => {
    if (op.op === "upsertDefinition" && canDefine(op.definitionId)) return;
    if (op.op === "updateComponent" && inScope(op.componentId)) {
      const keys = studioInputKeys(op.component);
      if ([...(consumed.get(op.componentId) ?? [])].some((key) => !keys.includes(key))) reject(i, "This would remove a filter from another query. Use a page-level edit.");
      return;
    }
    if (op.op === "upsertQuery" && allowed.has(op.queryId) && op.query.pageId === pageId) return;
    if (op.op === "removeQuery" && allowed.has(op.queryId)) return;
    reject(i, `${op.op} touches more than component ${anchor.componentId} and its queries.`);
  });
  return { ok: outOfScope.length === 0, outOfScope };
}

/** One-line, deterministic description of an op for diff previews and history. */
export function describeStudioOp(doc: AppDoc, op: StudioOp): string {
  const page = (id: PageId) => `"${doc.pages[id]?.name ?? id}"`;
  const component = (id: ComponentId) => {
    const c = doc.components[id];
    return c ? `${studioCatalogType(c)} ${id}` : id;
  };
  switch (op.op) {
    case "setApp":
      return op.name ? `Rename App to "${op.name}"` : "Update App description";
    case "addPage":
      return `Add page "${op.name}"`;
    case "updatePage":
      return `Update page ${page(op.pageId)}`;
    case "removePage":
      return `Remove page ${page(op.pageId)}`;
    case "setHome":
      return `Make ${page(op.pageId)} Home`;
    case "addComponent":
      return `Add ${studioCatalogType(op.component)} to ${page(op.pageId)}`;
    case "updateComponent":
      return `Update ${component(op.componentId)}`;
    case "moveComponent":
      return `Move ${component(op.componentId)} to position ${op.index + 1}`;
    case "removeComponent":
      return `Remove ${component(op.componentId)}`;
    case "upsertDefinition":
      return `${doc.definitions?.[op.definitionId] ? "Update" : "Add"} custom component "${op.definition.name}"`;
    case "removeDefinition":
      return `Remove custom component "${doc.definitions?.[op.definitionId]?.name ?? op.definitionId}"`;
    case "upsertQuery":
      return `${doc.queries[op.queryId] ? "Update" : "Add"} ${op.query.kind} query on ${op.query.resource}`;
    case "removeQuery":
      return `Remove query ${op.queryId}`;
  }
}
