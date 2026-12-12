import { STUDIO_LIMITS, type AppDoc, type PageId, type QueryId, type StudioComponent, type StudioOp } from "@helm/protocol";
import { newComponentId, newQueryId } from "./model";

export function duplicateReason(doc: AppDoc, pageId: PageId, component: StudioComponent) {
  const page = doc.pages[pageId];
  if (!page || page.components.length >= STUDIO_LIMITS.maxComponentsPerPage) return "This page has no room for another component.";
  if (component.type !== "table" || !component.query) return;
  const calls = Object.values(doc.queries).filter((query) => query.pageId === pageId).length;
  const joins = new Set(component.columns.flatMap((column) => column.from ? [column.from] : []));
  if (calls + 1 + joins.size > STUDIO_LIMITS.pageCallBudget) return `A copy would exceed the limit of ${STUDIO_LIMITS.pageCallBudget} queries per page.`;
}

/**
 * Tables own their list's paging and sort. Give the copy its own list and one copy of each
 * referenced join. Page filters, links, and the action's read-only subject record stay shared.
 */
export function duplicateOps(doc: AppDoc, pageId: PageId, source: StudioComponent, index: number) {
  const componentId = newComponentId();
  const component = structuredClone(source);
  const ops: StudioOp[] = [];
  if (component.type === "table" && component.query) {
    const list = doc.queries[component.query];
    if (list?.kind !== "list") return;
    const parent = newQueryId();
    ops.push({ op: "upsertQuery", queryId: parent, query: list });
    component.query = parent;
    const copies = new Map<QueryId, QueryId>();
    for (const column of component.columns) {
      if (!column.from) continue;
      let queryId = copies.get(column.from);
      if (!queryId) {
        const join = doc.queries[column.from];
        if (join?.kind !== "lookup" && join?.kind !== "aggregate") return;
        queryId = newQueryId();
        copies.set(column.from, queryId);
        ops.push({ op: "upsertQuery", queryId, query: { ...join, via: { ...join.via, parent } } });
      }
      column.from = queryId;
    }
  }
  ops.push({ op: "addComponent", pageId, componentId, component, index });
  return { ops, componentId };
}
