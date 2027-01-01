import { z } from "zod";
import {
  ActionIdSchema,
  AppActionSchema,
  AppConnectionSlotSchema,
  type AppDoc,
  AppDocSchema,
  type ComponentId,
  ComponentIdSchema,
  componentDirectChildren,
  componentParentMap,
  type DefinitionId,
  DefinitionIdSchema,
  duplicateComponentTree,
  duplicatePageTree,
  ensureStableIds,
  isContainerComponent,
  ItemIdSchema,
  type PageId,
  PageIdSchema,
  pageAllComponentIds,
  type QueryId,
  QueryIdSchema,
  queryInputValues,
  STUDIO_LIMITS,
  StudioComponentSchema,
  StudioConnectionIdSchema,
  StudioDefinitionSchema,
  type StudioIssue,
  StudioNameSchema,
  StudioPageParamSchema,
  StudioQuerySchema,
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
 * Typed author edits. Both the visual editor and agents change an App only
 * through these ops, batched atomically. Applying is pure and deterministic.
 */

const pageName = z.string().trim().min(1).max(80);
const pageParams = z.record(StudioNameSchema, StudioPageParamSchema);
const index = z.number().int().nonnegative();

export const StudioOpSchema = z.discriminatedUnion("op", [
  z.strictObject({
    op: z.literal("setApp"),
    name: z.string().trim().min(1).max(120).optional(),
    icon: z.string().trim().max(40).nullable().optional(),
    description: z.string().max(500).nullable().optional(),
  }),
  z.strictObject({ op: z.literal("upsertConnection"), slot: StudioConnectionIdSchema, connection: AppConnectionSlotSchema }),
  z.strictObject({ op: z.literal("removeConnection"), slot: StudioConnectionIdSchema }),
  z.strictObject({ op: z.literal("addPage"), pageId: PageIdSchema, name: pageName, params: pageParams.optional(), returnTo: PageIdSchema.optional() }),
  z.strictObject({
    op: z.literal("updatePage"),
    pageId: PageIdSchema,
    name: pageName.optional(),
    params: pageParams.nullable().optional(),
    returnTo: PageIdSchema.nullable().optional(),
    emptyText: z.string().max(200).nullable().optional(),
    errorText: z.string().max(200).nullable().optional(),
  }),
  z.strictObject({ op: z.literal("removePage"), pageId: PageIdSchema }),
  z.strictObject({ op: z.literal("duplicatePage"), sourcePageId: PageIdSchema, name: pageName.optional() }),
  z.strictObject({ op: z.literal("setHome"), pageId: PageIdSchema }),
  z.strictObject({
    op: z.literal("addComponent"),
    pageId: PageIdSchema,
    componentId: ComponentIdSchema,
    component: StudioComponentSchema,
    /** Optional container parent on `pageId` (section, dialog, tabs, columns). */
    parentId: ComponentIdSchema.optional(),
    /** Required when `parentId` is a `tabs` or `columns` container. */
    slotId: ItemIdSchema.optional(),
    index: index.optional(),
  }),
  z.strictObject({ op: z.literal("updateComponent"), componentId: ComponentIdSchema, component: StudioComponentSchema }),
  z.strictObject({
    op: z.literal("moveComponent"),
    componentId: ComponentIdSchema,
    targetPageId: PageIdSchema.optional(),
    /** `null` moves to page top-level; omitted keeps current parent. */
    parentId: ComponentIdSchema.nullable().optional(),
    slotId: ItemIdSchema.nullable().optional(),
    index,
  }),
  z.strictObject({ op: z.literal("removeComponent"), componentId: ComponentIdSchema }),
  z.strictObject({ op: z.literal("duplicateComponent"), sourceComponentId: ComponentIdSchema }),
  z.strictObject({ op: z.literal("upsertAction"), actionId: ActionIdSchema, action: AppActionSchema }),
  z.strictObject({ op: z.literal("removeAction"), actionId: ActionIdSchema }),
  z.strictObject({ op: z.literal("upsertDefinition"), definitionId: DefinitionIdSchema, definition: StudioDefinitionSchema }),
  z.strictObject({ op: z.literal("removeDefinition"), definitionId: DefinitionIdSchema }),
  z.strictObject({ op: z.literal("upsertQuery"), queryId: QueryIdSchema, query: StudioQuerySchema }),
  z.strictObject({ op: z.literal("removeQuery"), queryId: QueryIdSchema }),
]);
export type StudioOp = z.infer<typeof StudioOpSchema>;

export const STUDIO_MAX_OPS_PER_EDIT = 200;

export const StudioEditSchema = z.strictObject({
  baseRevision: z.number().int().nonnegative(),
  ops: z.array(StudioOpSchema).min(1).max(STUDIO_MAX_OPS_PER_EDIT),
});
export type StudioEdit = z.infer<typeof StudioEditSchema>;

export type StudioApplyResult = { ok: true; doc: AppDoc } | { ok: false; opIndex: number; message: string };

/**
 * Apply ops in order to a copy of `doc`. Does not check or bump the revision
 * and does not validate the result. Fails on the first op that cannot apply.
 */
export function applyStudioOps(doc: AppDoc, ops: readonly StudioOp[]): StudioApplyResult {
  const next = structuredClone(doc);
  for (let i = 0; i < ops.length; i++) {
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
 * The save path: refuse a stale base, apply the ops, assign stable inner ids,
 * re-check the schema, and refuse a result with `error` issues.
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
  const parsed = AppDocSchema.safeParse({ ...ensureStableIds(applied.doc), revision: doc.revision + 1 });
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
// Container slot lookup & detachment helpers
// ---------------------------------------------------------------------------

function targetChildrenArray(doc: AppDoc, pageId: PageId, parentId?: ComponentId | null, slotId?: string | null): ComponentId[] | string {
  const page = doc.pages[pageId];
  if (!page) return `Page ${pageId} does not exist.`;
  if (!parentId) return page.components;
  const container = doc.components[parentId];
  if (!container) return `Container ${parentId} does not exist.`;
  if (!isContainerComponent(container)) return `Component ${parentId} cannot hold child components.`;
  if (pageOfComponent(doc, parentId) !== pageId) return `Container ${parentId} is not on page ${pageId}.`;
  if (container.type === "section" || container.type === "dialog") return container.children;
  if (container.type === "tabs") {
    const tab = slotId ? container.tabs.find((t) => t.id === slotId) : container.tabs[0];
    return tab ? tab.children : `Tab ${slotId} does not exist in ${parentId}.`;
  }
  const col = slotId ? container.columns.find((c) => c.id === slotId) : container.columns[0];
  return col ? col.children : `Column ${slotId} does not exist in ${parentId}.`;
}

function detachComponent(doc: AppDoc, componentId: ComponentId): void {
  for (const page of Object.values(doc.pages)) {
    page.components = page.components.filter((id) => id !== componentId);
  }
  for (const c of Object.values(doc.components)) {
    if (c.type === "section" || c.type === "dialog") {
      c.children = c.children.filter((id) => id !== componentId);
    } else if (c.type === "tabs") {
      for (const tab of c.tabs) tab.children = tab.children.filter((id) => id !== componentId);
    } else if (c.type === "columns") {
      for (const col of c.columns) col.children = col.children.filter((id) => id !== componentId);
    }
  }
}

function isDescendant(doc: AppDoc, ancestorId: ComponentId, candidateId: ComponentId): boolean {
  if (ancestorId === candidateId) return true;
  const seen = new Set<ComponentId>();
  const stack: ComponentId[] = [ancestorId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const c = doc.components[cur];
    if (!c || !isContainerComponent(c)) continue;
    for (const child of componentDirectChildren(c)) {
      if (child === candidateId) return true;
      stack.push(child);
    }
  }
  return false;
}

function subtreeIds(doc: AppDoc, rootId: ComponentId): ComponentId[] {
  const out: ComponentId[] = [];
  const seen = new Set<ComponentId>();
  const visit = (id: ComponentId) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push(id);
    const c = doc.components[id];
    if (c && isContainerComponent(c)) for (const child of componentDirectChildren(c)) visit(child);
  };
  visit(rootId);
  return out;
}

// ---------------------------------------------------------------------------
// Op application
// ---------------------------------------------------------------------------

function applyOne(doc: AppDoc, op: StudioOp): string | null {
  switch (op.op) {
    case "setApp":
      if (op.name !== undefined) doc.name = op.name;
      if (op.icon === null) delete doc.icon;
      else if (op.icon !== undefined) doc.icon = op.icon;
      if (op.description === null) delete doc.description;
      else if (op.description !== undefined) doc.description = op.description;
      return null;
    case "upsertConnection":
      (doc.connections ??= {})[op.slot] = op.connection;
      return null;
    case "removeConnection":
      if (!doc.connections?.[op.slot]) return `Connection ${op.slot} does not exist.`;
      delete doc.connections[op.slot];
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
      if (op.emptyText === null) delete page.emptyText;
      else if (op.emptyText !== undefined) page.emptyText = op.emptyText;
      if (op.errorText === null) delete page.errorText;
      else if (op.errorText !== undefined) page.errorText = op.errorText;
      return null;
    }
    case "removePage":
      if (!doc.pages[op.pageId]) return `Page ${op.pageId} does not exist.`;
      if (op.pageId === doc.homePageId) return "Home cannot be removed; make another page Home first.";
      removePage(doc, op.pageId);
      return null;
    case "duplicatePage": {
      if (!doc.pages[op.sourcePageId]) return `Page ${op.sourcePageId} does not exist.`;
      const dup = duplicatePageTree(doc, op.sourcePageId, { ...(op.name ? { name: op.name } : {}) });
      doc.pages[dup.pageId] = dup.page;
      Object.assign(doc.components, dup.components);
      Object.assign(doc.queries, dup.queries);
      return null;
    }
    case "setHome":
      if (!doc.pages[op.pageId]) return `Page ${op.pageId} does not exist.`;
      doc.homePageId = op.pageId;
      return null;
    case "addComponent": {
      if (doc.components[op.componentId]) return `Component ${op.componentId} already exists.`;
      const target = targetChildrenArray(doc, op.pageId, op.parentId, op.slotId);
      if (typeof target === "string") return target;
      doc.components[op.componentId] = op.component;
      target.splice(Math.min(op.index ?? target.length, target.length), 0, op.componentId);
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
      const current = componentParentMap(doc).get(op.componentId);
      if (!current) return `Component ${op.componentId} is not on a page.`;
      const destPageId = op.targetPageId ?? current.parent.pageId;
      let destParentId: ComponentId | null;
      let destSlotId: string | null | undefined;
      if (op.parentId !== undefined) {
        destParentId = op.parentId;
        destSlotId = op.slotId;
      } else if (op.targetPageId && op.targetPageId !== current.parent.pageId) {
        destParentId = null;
        destSlotId = null;
      } else {
        destParentId = current.parent.kind === "page" ? null : current.parent.containerId;
        destSlotId = current.parent.kind === "tab" || current.parent.kind === "column" ? current.parent.slotId : null;
      }
      if (destParentId && isDescendant(doc, op.componentId, destParentId)) {
        return `Cannot move ${op.componentId} inside itself or its child ${destParentId}.`;
      }
      const target = targetChildrenArray(doc, destPageId, destParentId, destSlotId);
      if (typeof target === "string") return target;
      detachComponent(doc, op.componentId);
      // Re-resolve target array after detach (detach may replace array reference).
      const finalTarget = targetChildrenArray(doc, destPageId, destParentId, destSlotId);
      if (typeof finalTarget === "string") return finalTarget;
      finalTarget.splice(Math.min(op.index, finalTarget.length), 0, op.componentId);
      return null;
    }
    case "removeComponent": {
      if (!doc.components[op.componentId]) return `Component ${op.componentId} does not exist.`;
      const ids = subtreeIds(doc, op.componentId);
      const removedQueries: QueryId[] = [];
      detachComponent(doc, op.componentId);
      for (const id of ids) {
        const comp = doc.components[id];
        if (!comp) continue;
        removedQueries.push(...componentQueryRefs(comp));
        delete doc.components[id];
        if (studioInputKeys(comp).length) dropInputFilters(doc, id, new Set());
      }
      pruneQueries(doc, removedQueries);
      return null;
    }
    case "duplicateComponent": {
      const placement = componentParentMap(doc).get(op.sourceComponentId);
      if (!placement) return `Component ${op.sourceComponentId} is not on a page.`;
      const dup = duplicateComponentTree(doc, op.sourceComponentId);
      Object.assign(doc.components, dup.components);
      Object.assign(doc.queries, dup.queries);
      const parentId = placement.parent.kind === "page" ? null : placement.parent.containerId;
      const slotId = placement.parent.kind === "tab" || placement.parent.kind === "column" ? placement.parent.slotId : null;
      const target = targetChildrenArray(doc, placement.parent.pageId, parentId, slotId);
      if (typeof target === "string") return target;
      target.splice(Math.min(placement.index + 1, target.length), 0, dup.rootId);
      return null;
    }
    case "upsertAction":
      (doc.actions ??= {})[op.actionId] = op.action;
      return null;
    case "removeAction": {
      if (!doc.actions?.[op.actionId]) return `Action ${op.actionId} does not exist.`;
      const users = (Object.entries(doc.components) as [ComponentId, AppDoc["components"][ComponentId]][])
        .filter(([, c]) => (c.type === "code" && c.actions?.includes(op.actionId)) || (c.type === "widget" && c.kind === "button" && c.actionId === op.actionId))
        .map(([id]) => id);
      if (users.length > 0) return `Action ${op.actionId} is still used by ${users.join(", ")}.`;
      delete doc.actions[op.actionId];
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

function definitionInstances(doc: AppDoc, definitionId: DefinitionId): ComponentId[] {
  return (Object.keys(doc.components) as ComponentId[]).filter((id) => {
    const c = doc.components[id];
    return c?.type === "custom" && c.definitionId === definitionId;
  });
}

function queryReaders(doc: AppDoc, queryId: QueryId): string[] {
  const readers: string[] = [];
  for (const [id, component] of Object.entries(doc.components)) if (componentQueryRefs(component).includes(queryId)) readers.push(id);
  for (const [id, q] of Object.entries(doc.queries)) if ((q.kind === "lookup" || q.kind === "aggregate") && q.via.parent === queryId) readers.push(id);
  return readers;
}

function pruneQueries(doc: AppDoc, candidates: readonly QueryId[]): void {
  const pending = new Set(candidates);
  let changed = true;
  while (changed) {
    changed = false;
    for (const queryId of [...pending]) {
      const q = doc.queries[queryId];
      if (!q) { pending.delete(queryId); continue; }
      if (queryReaders(doc, queryId).length > 0) continue;
      delete doc.queries[queryId];
      pending.delete(queryId);
      if (q.kind === "lookup" || q.kind === "aggregate") pending.add(q.via.parent);
      changed = true;
    }
  }
}

function dropInputFilters(doc: AppDoc, inputId: ComponentId, keepKeys: ReadonlySet<string>): void {
  for (const q of Object.values(doc.queries)) {
    if (q.kind === "list" || q.kind === "lookup" || q.kind === "aggregate") {
      if (!q.filters) continue;
      const kept = q.filters.filter((f) => !("input" in f.value && f.value.input === inputId && !keepKeys.has(f.value.key)));
      if (kept.length === q.filters.length) continue;
      if (kept.length > 0) q.filters = kept;
      else delete q.filters;
    } else if (q.kind === "tool" || q.kind === "script") {
      if (!q.args) continue;
      for (const [k, v] of Object.entries(q.args)) {
        if ("input" in v && v.input === inputId && !keepKeys.has(v.key)) delete q.args[k];
      }
      if (Object.keys(q.args).length === 0) delete q.args;
    }
  }
}

function removePage(doc: AppDoc, pageId: PageId): void {
  const removed = pageAllComponentIds(doc, pageId);
  for (const componentId of removed) delete doc.components[componentId];
  for (const [queryId, q] of Object.entries(doc.queries) as [QueryId, AppDoc["queries"][QueryId]][]) {
    if (q.pageId === pageId) delete doc.queries[queryId];
  }
  delete doc.pages[pageId];
  const targets = (link: Parameters<typeof localLinkTarget>[1]) => localLinkTarget(doc, link) === pageId;
  for (const page of Object.values(doc.pages)) {
    if (page.returnTo === pageId) delete page.returnTo;
    for (const componentId of pageAllComponentIds(doc, Object.keys(doc.pages).find((k) => doc.pages[k as PageId] === page) as PageId)) {
      const component = doc.components[componentId];
      if (!component || !componentLinks(component).some((site) => targets(site.link))) continue;
      if (component.type === "widget") {
        if ("link" in component && component.link && targets(component.link)) {
          delete component.link;
          if (component.kind === "button" && component.action === "link") component.action = "refresh";
        }
        if (component.kind === "button" && component.toolAction?.after?.goTo && targets(component.toolAction.after.goTo)) {
          delete component.toolAction.after.goTo;
        }
      } else if (component.type === "detail") {
        for (const field of component.fields) if (field.link && targets(field.link)) delete field.link;
        for (const act of component.actions ?? []) if (act.after?.goTo && targets(act.after.goTo)) delete act.after.goTo;
      } else if (component.type === "form") {
        if (component.after?.goTo && targets(component.after.goTo)) delete component.after.goTo;
      } else if (component.type === "table") {
        for (const column of component.columns) if (column.link && targets(column.link)) delete column.link;
        if (component.rowLink && targets(component.rowLink)) delete component.rowLink;
        if (component.rowButtons) {
          component.rowButtons = component.rowButtons
            .map((b) => {
              const next = { ...b };
              if (next.link && targets(next.link)) delete next.link;
              if (next.action?.after?.goTo && targets(next.action.after.goTo)) delete next.action.after.goTo;
              return next;
            })
            .filter((b) => Boolean(b.link || b.action));
          if (component.rowButtons.length === 0) delete component.rowButtons;
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Assistant proposals: anchors and scope
// ---------------------------------------------------------------------------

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

export function checkProposalScope(doc: AppDoc, anchor: StudioSuggestAnchor, ops: readonly StudioOp[]): StudioScopeCheck {
  const outOfScope: StudioScopeCheck["outOfScope"] = [];
  if (anchor.kind === "app") return { ok: true, outOfScope };
  const reject = (opIndex: number, message: string) => outOfScope.push({ opIndex, message });

  const selected = studioAttachedIds(anchor);
  const pageComps = anchor.kind === "page" ? new Set(pageAllComponentIds(doc, anchor.pageId)) : undefined;
  const inScope = (id: ComponentId) => anchor.kind === "component"
    ? selected.includes(id)
    : pageComps?.has(id) ?? false;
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
      if (op.op === "duplicateComponent" && inScope(op.sourceComponentId)) return;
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
  const consumed = new Map<ComponentId, Set<string>>();
  for (const query of Object.values(doc.queries)) {
    for (const { value } of queryInputValues(query)) {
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
      return op.name ? `Rename App to "${op.name}"` : "Update App details";
    case "upsertConnection":
      return `Set connection "${op.connection.name}"`;
    case "removeConnection":
      return `Remove connection ${op.slot}`;
    case "addPage":
      return `Add page "${op.name}"`;
    case "updatePage":
      return `Update page ${page(op.pageId)}`;
    case "removePage":
      return `Remove page ${page(op.pageId)}`;
    case "duplicatePage":
      return `Duplicate page ${page(op.sourcePageId)}`;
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
    case "duplicateComponent":
      return `Duplicate ${component(op.sourceComponentId)}`;
    case "upsertAction":
      return `${doc.actions?.[op.actionId] ? "Update" : "Add"} action "${op.action.label}"`;
    case "removeAction":
      return `Remove action "${doc.actions?.[op.actionId]?.label ?? op.actionId}"`;
    case "upsertDefinition":
      return `${doc.definitions?.[op.definitionId] ? "Update" : "Add"} custom component "${op.definition.name}"`;
    case "removeDefinition":
      return `Remove custom component "${doc.definitions?.[op.definitionId]?.name ?? op.definitionId}"`;
    case "upsertQuery": {
      const target = op.query.kind === "tool" ? op.query.tool : op.query.kind === "script" ? op.query.automationId : op.query.resource;
      return `${doc.queries[op.queryId] ? "Update" : "Add"} ${op.query.kind} source on ${target}`;
    }
    case "removeQuery":
      return `Remove source ${op.queryId}`;
  }
}
