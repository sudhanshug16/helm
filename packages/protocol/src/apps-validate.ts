import {
  type AppDoc,
  type ComponentId,
  type PageId,
  type QueryId,
  type StudioComponent,
  type StudioConnectionMetadata,
  type StudioFilterOp,
  type StudioIssue,
  type StudioIssueSeverity,
  type StudioLink,
  type StudioPageParam,
  type StudioQuery,
  type StudioQueryValue,
  type StudioResourceMeta,
  STUDIO_FIELD_PATH_REGEX,
  STUDIO_LIMITS,
  STUDIO_READ_TOOLS,
  STUDIO_RECORD_WIDGET_REQUIRED,
  STUDIO_RESERVED_TOOLS,
  type StudioRecordWidgetKind,
  studioQueryFilters,
} from "./apps";
import { studioFieldBindings, studioInputKeys } from "./apps-catalog";

/** What a record view's value field means, as the blocker that asks for it. */
const RECORD_VALUE_HINT: Record<StudioRecordWidgetKind, string> = {
  calendar: "Choose the event date field.",
  timeline: "Choose the timestamp field.",
  recordTabs: "Choose a headline field.",
  accordion: "Choose a summary field.",
  tagList: "Choose a count field.",
  jsonExplorer: "Choose the JSON field to explore.",
  codeViewer: "Choose the text field to show.",
};

/**
 * Pure validation and analysis of an App document. Callers parse with
 * `AppDocSchema` first; this layer checks what a schema cannot: references,
 * paths against what each query loads, budgets, cycles, link targets,
 * reachability and (optionally) the connection's discovered metadata.
 */

export type StudioValidateContext = {
  /** Discovered metadata per connection. Fields, includes, scopes and tools are checked against it when present. */
  metadata?: readonly StudioConnectionMetadata[];
  /** Publish: every connection the App uses must have metadata. */
  requireMetadata?: boolean;
  /** Installed Apps, for cross-app link checks. Unknown targets are warnings (they render disabled). */
  apps?: Readonly<Record<string, { homePageId: PageId; pages: Readonly<Record<string, { params?: Readonly<Record<string, StudioPageParam>> }>> }>>;
  /** Known Site (Web App) ids. */
  sites?: readonly string[];
};

export type StudioValidation = {
  issues: StudioIssue[];
  /** No `error` issues: a draft save may store it. */
  saveable: boolean;
  /** No `error` or `blocker` issues: it may be published. */
  publishable: boolean;
  /** Pages reachable from Home through local links (Home first). */
  reachablePageIds: PageId[];
  /** Pages no link from Home reaches. Studio alerts on them; Publish lists them. */
  disconnectedPageIds: PageId[];
  /** MCP calls one load of each page may make (one per query). */
  callsByPage: Record<PageId, number>;
};

// ---------------------------------------------------------------------------
// Shared structural helpers (used by ops and runtime too)
// ---------------------------------------------------------------------------

const entries = <T extends Record<string, unknown>>(record: T) => Object.entries(record) as [Extract<keyof T, string>, T[keyof T]][];

/** Queries a component reads directly. */
export function componentQueryRefs(component: StudioComponent): QueryId[] {
  const refs: QueryId[] = [];
  if ("query" in component && component.query) refs.push(component.query);
  if (component.type === "table") {
    for (const column of component.columns) if (column.from) refs.push(column.from);
    if (component.batchAction?.record) refs.push(component.batchAction.record);
  }
  return [...new Set(refs)];
}

export type StudioLinkSite = {
  link: StudioLink;
  /** Dotted path inside the component. */
  path: string;
  /** Row values resolve against this query's row (table main row or detail record); null outside row context. */
  rowSource: QueryId | null;
  /** Sits on a cell or detail field, so `mailto` / `tel` are allowed. */
  cell: boolean;
};

/** Every link a component carries, with its context. */
export function componentLinks(component: StudioComponent): StudioLinkSite[] {
  const sites: StudioLinkSite[] = [];
  if (component.type === "link") sites.push({ link: component.link, path: "link", rowSource: null, cell: false });
  if (component.type === "widget" && "link" in component && component.link) {
    sites.push({ link: component.link, path: "link", rowSource: "query" in component ? component.query ?? null : null, cell: false });
  }
  if (component.type === "detail") {
    component.fields.forEach((field, i) => {
      if (field.link) sites.push({ link: field.link, path: `fields.${i}.link`, rowSource: component.query ?? null, cell: true });
    });
  }
  if (component.type === "table") {
    const row = component.query ?? null;
    component.columns.forEach((column, i) => {
      if (column.link) sites.push({ link: column.link, path: `columns.${i}.link`, rowSource: row, cell: true });
    });
    if (component.rowLink) sites.push({ link: component.rowLink, path: "rowLink", rowSource: row, cell: false });
    component.rowButtons?.forEach((button, i) => sites.push({ link: button.link, path: `rowButtons.${i}.link`, rowSource: row, cell: false }));
  }
  return sites;
}

/** Local page a link targets (a `page` link, or an `app` link back into this App). */
export function localLinkTarget(doc: AppDoc, link: StudioLink): PageId | null {
  if (link.kind === "page") return link.pageId;
  if (link.kind === "app" && link.appId === doc.id) return link.pageId ?? doc.homePageId;
  return null;
}

/** The page that lists a component, if any. */
export function pageOfComponent(doc: AppDoc, componentId: ComponentId): PageId | null {
  for (const [pageId, page] of entries(doc.pages)) if (page.components.includes(componentId)) return pageId;
  return null;
}

export type StudioQueryPlan = {
  /** Queries grouped into stages: each stage runs in parallel after the previous one. */
  stages: QueryId[][];
  /** Queries on a dependency cycle (never runnable); empty when acyclic. */
  cycle: QueryId[];
  /** Total calls for one page load (each query is at most one call). */
  calls: number;
};

/** Static call plan for one page: independent queries first, joined queries after their parent. */
export function planPageQueries(doc: AppDoc, pageId: PageId): StudioQueryPlan {
  const ids = entries(doc.queries).filter(([, q]) => q.pageId === pageId).map(([id]) => id);
  const parentOf = (id: QueryId): QueryId | null => {
    const q = doc.queries[id];
    return q && q.kind !== "list" && q.kind !== "get" ? q.via.parent : null;
  };
  const stages: QueryId[][] = [];
  const done = new Set<QueryId>();
  let pending = ids;
  while (pending.length > 0) {
    const ready = pending.filter((id) => {
      const parent = parentOf(id);
      return parent === null || done.has(parent) || !ids.includes(parent);
    });
    if (ready.length === 0) break;
    stages.push(ready);
    for (const id of ready) done.add(id);
    pending = pending.filter((id) => !done.has(id));
  }
  return { stages, cycle: pending, calls: ids.length };
}

/** Local pages reachable from Home by following links on reachable pages. */
export function analyzeAppLinks(doc: AppDoc): { reachablePageIds: PageId[]; disconnectedPageIds: PageId[] } {
  const reachable: PageId[] = [];
  const seen = new Set<PageId>();
  const queue: PageId[] = doc.pages[doc.homePageId] ? [doc.homePageId] : [];
  for (const id of queue) seen.add(id);
  while (queue.length > 0) {
    const pageId = queue.shift() as PageId;
    reachable.push(pageId);
    for (const componentId of doc.pages[pageId]?.components ?? []) {
      const component = doc.components[componentId];
      if (!component) continue;
      for (const site of componentLinks(component)) {
        const target = localLinkTarget(doc, site.link);
        if (target && doc.pages[target] && !seen.has(target)) {
          seen.add(target);
          queue.push(target);
        }
      }
    }
  }
  const disconnected = (Object.keys(doc.pages) as PageId[]).filter((id) => !seen.has(id));
  return { reachablePageIds: reachable, disconnectedPageIds: disconnected };
}

/** Placeholders used in batch action confirm text. */
export const STUDIO_CONFIRM_TOKEN_REGEX = /\{(count|record\.[A-Za-z0-9_.]+)\}/g;

// ---------------------------------------------------------------------------
// Validator
// ---------------------------------------------------------------------------

/** Validate an App document (already parsed with `AppDocSchema`). Pure and deterministic. */
export function validateApp(doc: AppDoc, ctx: StudioValidateContext = {}): StudioValidation {
  const issues: StudioIssue[] = [];
  const add = (
    severity: StudioIssueSeverity,
    code: string,
    message: string,
    path: string,
    ids: { pageId?: PageId; componentId?: ComponentId; queryId?: QueryId } = {},
  ) => issues.push({ severity, code, message, path, ...ids });

  const metaByConnection = new Map((ctx.metadata ?? []).map((m) => [m.connection, m]));
  const missingMetaReported = new Set<string>();
  const connectionMeta = (connection: string, path: string, ids: { componentId?: ComponentId; queryId?: QueryId }) => {
    const meta = metaByConnection.get(connection);
    if (!meta && ctx.requireMetadata && !missingMetaReported.has(connection)) {
      missingMetaReported.add(connection);
      add("blocker", "metadata_missing", `Refresh fields for connection "${connection}" before publishing.`, path, ids);
    }
    return meta;
  };
  const resourceMeta = (meta: StudioConnectionMetadata | undefined, resource: string) =>
    meta?.resources.find((r) => r.resource === resource);

  // --- pages, placement ----------------------------------------------------
  const pageIds = Object.keys(doc.pages) as PageId[];
  if (!doc.pages[doc.homePageId]) add("error", "dangling_ref", `Home page ${doc.homePageId} does not exist.`, "homePageId");
  if (pageIds.length > STUDIO_LIMITS.maxPages) add("error", "too_many_pages", `An App has at most ${STUDIO_LIMITS.maxPages} pages.`, "pages");

  const placement = new Map<ComponentId, PageId>();
  for (const [pageId, page] of entries(doc.pages)) {
    page.components.forEach((componentId, i) => {
      const path = `pages.${pageId}.components.${i}`;
      if (!doc.components[componentId]) add("error", "dangling_ref", `Component ${componentId} does not exist.`, path, { pageId });
      else if (placement.has(componentId)) add("error", "duplicate_component", `Component ${componentId} is placed twice.`, path, { pageId, componentId });
      else placement.set(componentId, pageId);
    });
    if (page.returnTo && !doc.pages[page.returnTo]) {
      add("error", "dangling_ref", `Back target ${page.returnTo} does not exist.`, `pages.${pageId}.returnTo`, { pageId });
    }
    if (pageId === doc.homePageId) {
      const required = entries(page.params ?? {}).filter(([, p]) => p.required !== false).map(([name]) => name);
      if (required.length > 0) add("blocker", "home_requires_params", `Home cannot require params (${required.join(", ")}).`, `pages.${pageId}.params`, { pageId });
    }
  }
  for (const componentId of Object.keys(doc.components) as ComponentId[]) {
    if (!placement.has(componentId)) add("error", "unplaced_component", `Component ${componentId} is not on any page.`, `components.${componentId}`, { componentId });
  }

  // Definitions are app-wide. Check even unused templates so later instances
  // can safely share them without inheriting missing or incompatible parts.
  const definitions = entries(doc.definitions ?? {});
  if (definitions.length > STUDIO_LIMITS.maxDefinitions) {
    add("error", "too_many_definitions", `Use at most ${STUDIO_LIMITS.maxDefinitions} custom component definitions.`, "definitions");
  }
  for (const [id, definition] of definitions) {
    const base = `definitions.${id}`;
    if (Object.keys(definition.props).length > STUDIO_LIMITS.maxDefinitionProps) {
      add("error", "too_many_props", `Use at most ${STUDIO_LIMITS.maxDefinitionProps} properties.`, `${base}.props`);
    }
    definition.parts.forEach((part, i) => {
      const path = `${base}.parts.${i}.prop`;
      const numeric = part.kind === "progress" || part.kind === "stat";
      if (part.prop && !Object.hasOwn(definition.props, part.prop)) {
        add("error", "unknown_prop", `No property named "${part.prop}".`, path);
      } else if (part.prop && numeric && definition.props[part.prop]?.type !== "number") {
        add("error", "wrong_prop_type", `A ${part.kind} needs a numeric property.`, path);
      } else if (part.kind !== "divider" && part.kind !== "spacer" && !part.prop && (numeric || !part.label)) {
        add("blocker", "incomplete_component", `Choose a property for this ${part.kind}.`, path);
      }
    });
  }

  // --- value checks -----------------------------------------------------------
  const checkParam = (pageId: PageId, name: string, path: string, ids: { componentId?: ComponentId; queryId?: QueryId }) => {
    if (!doc.pages[pageId]?.params?.[name]) add("error", "dangling_param", `Page has no param "${name}".`, path, { pageId, ...ids });
  };
  const checkQueryValue = (pageId: PageId, value: StudioQueryValue, op: StudioFilterOp, path: string, queryId: QueryId) => {
    if ("param" in value) checkParam(pageId, value.param, path, { queryId });
    if ("input" in value) {
      const input = doc.components[value.input];
      if (!input || !studioInputKeys(input).length) add("error", "dangling_ref", `Filter input ${value.input} does not exist.`, path, { pageId, queryId });
      else if (placement.get(value.input) !== pageId) add("error", "cross_page_ref", `Filter input ${value.input} is on another page.`, path, { pageId, queryId });
      else if (!studioInputKeys(input).includes(value.key)) add("error", "dangling_ref", `Filter input has no field "${value.key}".`, path, { pageId, queryId });
      else if (input.type === "widget") {
        if ("query" in input && input.query === queryId) add("error", "input_cycle", "A choice control cannot filter its own options query.", path, { pageId, queryId });
        if (input.kind === "multiselect" && op !== "in") add("error", "invalid_filter", "A multiselect needs an in filter.", path, { pageId, queryId });
        if ((input.kind === "checkbox" || input.kind === "switch") && !["eq", "neq", "in"].includes(op)) {
          add("error", "invalid_filter", "A boolean control needs eq, neq or in.", path, { pageId, queryId });
        }
      }
    }
  };

  /** Check a field path read from rows of `q` (a cell, condition, link value or join key). */
  const checkRowPath = (q: StudioQuery, queryId: QueryId, field: string, path: string, ids: { pageId?: PageId; componentId?: ComponentId }) => {
    const at = { ...ids, queryId };
    if (q.kind === "aggregate") {
      if (field !== q.via.field && !q.metrics.includes(field)) {
        add("error", "field_not_loaded", `"${field}" is not a metric or group key of the aggregate.`, path, at);
      }
      return;
    }
    if (!STUDIO_FIELD_PATH_REGEX.test(field)) {
      add("error", "invalid_path", `"${field}" is not a field path.`, path, at);
      return;
    }
    const [first = "", second] = field.split(".");
    const includes = q.includes ?? [];
    const meta = resourceMeta(metaByConnection.get(q.connection), q.resource);
    if (second !== undefined && includes.includes(first)) {
      const target = meta?.includes.find((i) => i.name === first);
      const targetMeta = target ? resourceMeta(metaByConnection.get(q.connection), target.resource) : undefined;
      if (targetMeta && !hasColumn(targetMeta, second)) add("blocker", "unknown_field", `"${field}" is not a field of ${target?.resource}.`, path, at);
      return;
    }
    if (q.kind !== "get" && q.fields && !q.fields.includes(first) && !(q.kind === "lookup" && q.via.field === first)) {
      add("error", "field_not_loaded", `"${first}" is not in the query's fields.`, path, at);
      return;
    }
    if (meta && !hasColumn(meta, first) && !(q.kind === "get" && meta.extraFields.includes(first))) {
      add("blocker", "unknown_field", `"${first}" is not a field of ${q.resource}.`, path, at);
    }
  };

  // --- queries ------------------------------------------------------------------
  const callsByPage = Object.fromEntries(pageIds.map((id) => [id, 0])) as Record<PageId, number>;
  for (const [queryId, q] of entries(doc.queries)) {
    const base = `queries.${queryId}`;
    const at = { queryId, pageId: q.pageId };
    if (!doc.pages[q.pageId]) {
      add("error", "dangling_ref", `Query page ${q.pageId} does not exist.`, `${base}.pageId`, { queryId });
      continue;
    }
    callsByPage[q.pageId] = (callsByPage[q.pageId] ?? 0) + 1;
    studioQueryFilters(q).forEach((filter, i) => {
      checkQueryValue(q.pageId, filter.value, filter.op, `${base}.filters.${i}.value`, queryId);
      if (filter.op === "is_null" && !("const" in filter.value && typeof filter.value.const === "boolean")) {
        add("error", "invalid_filter", "is_null takes a constant true or false.", `${base}.filters.${i}.value`, at);
      }
    });
    if (q.kind === "get") {
      if ("param" in q.id) checkParam(q.pageId, q.id.param, `${base}.id`, { queryId });
      else if (q.id.const === null || Array.isArray(q.id.const) || q.id.const === "") add("error", "invalid_value", "A record id must be one non-empty value.", `${base}.id`, at);
    }
    if (q.kind === "list" && q.sort?.field.includes(".")) add("error", "unsafe_sort", "Sort only on the resource's own fields.", `${base}.sort.field`, at);
    if (q.kind === "lookup" || q.kind === "aggregate") {
      const parent = doc.queries[q.via.parent];
      if (!parent) add("error", "dangling_ref", `Parent query ${q.via.parent} does not exist.`, `${base}.via.parent`, at);
      else if (parent.pageId !== q.pageId) add("error", "cross_page_ref", "A joined query must be on its parent's page.", `${base}.via.parent`, at);
      else if (parent.kind !== "list") add("error", "invalid_join", "A joined query's parent must be a list query (one level, no chains or cycles).", `${base}.via.parent`, at);
      else checkRowPath(parent, q.via.parent, q.via.parentField, `${base}.via.parentField`, { pageId: q.pageId });
      if (!STUDIO_FIELD_PATH_REGEX.test(q.via.field) || q.via.field.split(".").length > 2) {
        add("error", "invalid_path", "Join field must be a column or include.column.", `${base}.via.field`, at);
      }
    }

    // Connection metadata: tool, resource, fields, includes, scopes.
    const meta = connectionMeta(q.connection, base, { queryId });
    if (meta) {
      const rm = resourceMeta(meta, q.resource);
      const tool = q.kind === "list" && rm?.stripeListTool ? rm.stripeListTool : STUDIO_READ_TOOLS[q.kind];
      if (rm?.stripeListTool && (q.kind !== "list" || q.filters?.length || q.sort || q.scopes?.length || q.includes?.length)) {
        add("blocker", "unsupported_list", "Use a simple list of recent Stripe records without filters, includes or sorting.", base, at);
      }
      if (!meta.tools.some((t) => t.name === tool)) add("blocker", "tool_unavailable", `Connection "${q.connection}" does not offer ${tool}.`, `${base}.connection`, at);
      if (!rm) add("blocker", "unknown_resource", `Connection "${q.connection}" has no resource "${q.resource}".`, `${base}.resource`, at);
      else {
        const includes = "includes" in q ? (q.includes ?? []) : [];
        includes.forEach((name, i) => {
          if (!rm.includes.some((inc) => inc.name === name)) add("blocker", "unknown_include", `"${name}" is not an include of ${q.resource}.`, `${base}.includes.${i}`, at);
        });
        (q.kind === "get" ? [] : (q.scopes ?? [])).forEach((name, i) => {
          if (!rm.scopes.includes(name)) add("blocker", "unknown_scope", `"${name}" is not a scope of ${q.resource}.`, `${base}.scopes.${i}`, at);
        });
        const fieldList = q.kind === "list" || q.kind === "lookup" ? (q.fields ?? []) : [];
        fieldList.forEach((field, i) => {
          if (!hasColumn(rm, field.split(".")[0] ?? "")) add("blocker", "unknown_field", `"${field}" is not a field of ${q.resource}.`, `${base}.fields.${i}`, at);
        });
        studioQueryFilters(q).forEach((filter, i) => {
          if (!filterFieldKnown(meta, rm, filter.field)) add("blocker", "unknown_field", `"${filter.field}" is not a filterable field of ${q.resource}.`, `${base}.filters.${i}.field`, at);
        });
        if (q.kind === "list" && q.sort && !hasColumn(rm, q.sort.field)) add("blocker", "unknown_field", `"${q.sort.field}" is not a field of ${q.resource}.`, `${base}.sort.field`, at);
        if ((q.kind === "lookup" || q.kind === "aggregate") && !filterFieldKnown(meta, rm, q.via.field)) {
          add("blocker", "unknown_field", `"${q.via.field}" is not a field of ${q.resource}.`, `${base}.via.field`, at);
        }
        if (q.kind === "aggregate") {
          q.metrics.forEach((metric, i) => {
            const field = metric.split(":")[1];
            if (field && !hasColumn(rm, field.split(".")[0] ?? "")) add("blocker", "unknown_field", `"${field}" is not a field of ${q.resource}.`, `${base}.metrics.${i}`, at);
          });
        }
      }
    }
  }
  for (const pageId of pageIds) {
    const plan = planPageQueries(doc, pageId);
    if (plan.cycle.length > 0) add("error", "query_cycle", `Queries ${plan.cycle.join(", ")} depend on each other.`, `pages.${pageId}`, { pageId });
    if (plan.calls > STUDIO_LIMITS.pageCallBudget) {
      add("error", "over_budget", `A page may make at most ${STUDIO_LIMITS.pageCallBudget} calls; this one makes ${plan.calls}.`, `pages.${pageId}`, { pageId });
    }
  }

  // --- links ----------------------------------------------------------------------
  const checkLink = (pageId: PageId, componentId: ComponentId, site: StudioLinkSite, base: string) => {
    const path = `${base}.${site.path}`;
    const ids = { pageId, componentId };
    const { link } = site;
    if ((link.kind === "mailto" || link.kind === "tel") && !site.cell) {
      add("error", "link_not_allowed", `${link.kind} links only sit on a cell or detail field.`, path, ids);
      return;
    }
    if (link.kind !== "page" && link.kind !== "app") {
      if (link.kind === "site" && ctx.sites && !ctx.sites.includes(link.siteId)) add("warning", "link_target_unknown", `Site "${link.siteId}" is not installed.`, path, ids);
      return;
    }
    for (const [name, value] of entries(link.params ?? {})) {
      const valuePath = `${path}.params.${name}`;
      if ("param" in value) checkParam(pageId, value.param, valuePath, { componentId });
      if ("row" in value) {
        const source = site.rowSource ? doc.queries[site.rowSource] : undefined;
        if (!site.rowSource) add("error", "row_outside_row_context", "Only links on a row or record can read row fields.", valuePath, ids);
        else if (source) checkRowPath(source, site.rowSource, value.row, valuePath, ids);
      }
    }
    const local = localLinkTarget(doc, link);
    let targetParams: Readonly<Record<string, StudioPageParam>> | undefined;
    if (local) {
      const target = doc.pages[local];
      if (!target) {
        add("error", "dangling_link", `Link target page ${local} does not exist.`, path, ids);
        return;
      }
      targetParams = target.params ?? {};
    } else if (link.kind === "app") {
      const app = ctx.apps?.[link.appId];
      if (!ctx.apps) return;
      if (!app) {
        add("warning", "link_target_unknown", `App ${link.appId} is not installed; the link renders disabled.`, path, ids);
        return;
      }
      const target = app.pages[link.pageId ?? app.homePageId];
      if (!target) {
        add("warning", "link_target_unknown", `App ${link.appId} has no page ${link.pageId}; the link renders disabled.`, path, ids);
        return;
      }
      targetParams = target.params ?? {};
    }
    if (!targetParams) return;
    const severity: StudioIssueSeverity = local ? "error" : "warning";
    for (const name of Object.keys(link.params ?? {})) {
      if (!targetParams[name]) add(severity, "unknown_param", `Target page has no param "${name}".`, `${path}.params.${name}`, ids);
    }
    for (const [name, param] of entries(targetParams)) {
      if (param.required !== false && !link.params?.[name]) add(local ? "blocker" : "warning", "missing_param", `Link must pass required param "${name}".`, `${path}.params`, ids);
    }
  };

  // --- components -----------------------------------------------------------------
  const referenced = new Set<QueryId>();
  const inputsRead = new Set<ComponentId>();
  for (const q of Object.values(doc.queries)) {
    for (const filter of studioQueryFilters(q)) if ("input" in filter.value) inputsRead.add(filter.value.input);
    if (q.kind === "lookup" || q.kind === "aggregate") referenced.add(q.via.parent);
  }
  const tableOfQuery = new Map<QueryId, ComponentId>();

  for (const [componentId, component] of entries(doc.components)) {
    const pageId = placement.get(componentId);
    if (!pageId) continue;
    const base = `components.${componentId}`;
    const ids = { pageId, componentId };
    for (const ref of componentQueryRefs(component)) referenced.add(ref);

    /** Resolve a query ref of this component; reports dangling / kind / page problems. */
    const ownQuery = (queryId: QueryId | undefined, kinds: readonly StudioQuery["kind"][], path: string, label: string) => {
      if (!queryId) {
        add("blocker", "incomplete_component", `Choose a ${label}.`, path, ids);
        return undefined;
      }
      const q = doc.queries[queryId];
      if (!q) add("error", "dangling_ref", `Query ${queryId} does not exist.`, path, ids);
      else if (q.pageId !== pageId) add("error", "cross_page_ref", `Query ${queryId} is on another page.`, path, ids);
      else if (!kinds.includes(q.kind)) add("error", "wrong_query_kind", `Expected a ${kinds.join(" or ")} query, got ${q.kind}.`, path, ids);
      else return q;
      return undefined;
    };

    for (const site of componentLinks(component)) checkLink(pageId, componentId, site, base);

    if (component.type === "widget" || component.type === "custom") {
      const queryId = "query" in component ? component.query : undefined;
      const bindings = studioFieldBindings(component);
      if (queryId || bindings.length) {
        const q = ownQuery(queryId, ["list", "get"], `${base}.query`, "list or record query");
        if (q && queryId) {
          for (const [key, field] of bindings) checkRowPath(q, queryId, field, `${base}.${key}`, ids);
        }
      }
    }

    switch (component.type) {
      case "text":
      case "link":
        break;
      case "custom": {
        const definition = doc.definitions?.[component.definitionId];
        if (!definition) {
          add("error", "dangling_ref", `Definition ${component.definitionId} does not exist.`, `${base}.definitionId`, ids);
          break;
        }
        for (const [name, value] of Object.entries(component.props ?? {})) {
          const path = `${base}.props.${name}`;
          const prop = definition.props[name];
          if (!prop || !Object.hasOwn(definition.props, name)) add("error", "unknown_prop", `No property named "${name}".`, path, ids);
          else if (typeof value !== typeof prop.default) add("error", "wrong_prop_type", `"${name}" must be ${prop.type}.`, path, ids);
        }
        const keys = Object.keys(component.fields ?? {});
        for (const name of keys) {
          if (!Object.hasOwn(definition.props, name)) add("error", "unknown_prop", `No property named "${name}".`, `${base}.fields.${name}`, ids);
        }
        if (component.query && !keys.length) add("blocker", "incomplete_component", "Bind at least one property to this query.", `${base}.fields`, ids);
        break;
      }
      case "widget": {
        const needs = (path: string, message: string) => add("blocker", "incomplete_component", message, `${base}.${path}`, ids);
        const invalid = (path: string, message: string) => add("error", "invalid_widget", message, `${base}.${path}`, ids);
        const bound = "query" in component && !!component.query;
        switch (component.kind) {
          case "rating":
          case "number":
          case "slider": {
            const min = component.min ?? (component.kind === "number" ? -Infinity : 0);
            const max = component.max ?? (component.kind === "number" ? Infinity : component.kind === "rating" ? 5 : 100);
            if (max <= min) invalid("max", "Maximum must be greater than minimum.");
            if (component.kind === "rating" && (min !== 0 || !Number.isInteger(max) || max > 10 || (component.step ?? 1) !== 1)) {
              invalid("max", "A rating uses whole stars from 0 to a maximum of 1–10.");
            }
            break;
          }
          case "select":
          case "radio":
          case "segmented":
          case "multiselect": {
            if (!bound && !component.options?.length) needs("options", "Add options or bind a query.");
            if (bound && !component.labelField) needs("labelField", "Choose an option label field.");
            if (bound && !component.valueField) needs("valueField", "Choose an option value field.");
            const values = component.options?.map((option) => option.value) ?? [];
            if (values.length !== new Set(values).size) invalid("options", "Each option needs a distinct value.");
            break;
          }
          case "map": {
            if (bound && !component.latField) needs("latField", "Choose a latitude field.");
            if (bound && !component.lngField) needs("lngField", "Choose a longitude field.");
            if (!bound && !component.pins?.length) needs("pins", "Add map pins or bind a query.");
            if (component.latField && component.latField === component.lngField) invalid("lngField", "Latitude and longitude need different fields.");
            const categories = component.styles?.map((style) => style.category) ?? [];
            if (categories.length !== new Set(categories).size) invalid("styles", "Use one pin style per category.");
            break;
          }
          case "button":
            if (component.action === "link" && !component.link) needs("link", "Choose a destination.");
            if (component.action !== "link" && component.link) invalid("link", "Only a navigation button can have a link.");
            break;
          case "list":
          case "cards":
          case "kanban":
          case "barChart":
          case "lineChart":
          case "areaChart":
          case "pieChart":
          case "donutChart":
            if (!bound && !studioFieldBindings(component).length) needs("query", "Choose a list or record query.");
            if (!component.labelField) needs("labelField", "Choose a label field.");
            if (component.kind.endsWith("Chart") && !component.valueField) needs("valueField", "Choose a numeric field.");
            if (component.kind === "kanban" && !component.categoryField) needs("categoryField", "Choose a grouping field.");
            break;
          case "calendar":
          case "timeline":
          case "recordTabs":
          case "accordion":
          case "tagList":
          case "jsonExplorer":
          case "codeViewer": {
            // Field-path, query kind and page checks ran generically above; here only completeness.
            if (!bound && !studioFieldBindings(component).length) needs("query", "Choose a list or record query.");
            const message = { labelField: "Choose a label field.", valueField: RECORD_VALUE_HINT[component.kind] };
            for (const key of STUDIO_RECORD_WIDGET_REQUIRED[component.kind]) if (!component[key]) needs(key, message[key]);
            const { labelField, valueField } = component;
            if ((component.kind === "jsonExplorer" || component.kind === "codeViewer") && labelField && labelField === valueField) {
              invalid("valueField", "Show a different field than the record label.");
            }
            break;
          }
          case "heading":
          case "markdown":
          case "alert":
          case "badge":
          case "stat":
          case "progress":
          case "image":
            if (bound && !component.valueField) needs("valueField", "Choose a value field.");
            if (!bound && component.kind === "image" && !component.src) needs("src", "Add an HTTPS image URL or bind a query.");
            if (!bound && "text" in component && !component.text.trim()) needs("text", "Enter text or bind a query.");
            if (!bound && (component.kind === "stat" || component.kind === "progress") && component.value === undefined) needs("value", "Enter a value or bind a query.");
            break;
        }
        if (studioInputKeys(component).length && !inputsRead.has(componentId)) add("warning", "unused_filters", "No query reads this control.", base, ids);
        break;
      }
      case "filters": {
        if (component.fields.length === 0) add("blocker", "incomplete_component", "Add at least one filter field.", `${base}.fields`, ids);
        const keys = new Set<string>();
        component.fields.forEach((field, i) => {
          if (keys.has(field.key)) add("error", "duplicate_key", `Filter key "${field.key}" is used twice.`, `${base}.fields.${i}.key`, ids);
          keys.add(field.key);
          if (field.input === "select" && !field.options?.length) add("blocker", "incomplete_component", "A select filter needs options.", `${base}.fields.${i}.options`, ids);
        });
        if (!inputsRead.has(componentId)) add("warning", "unused_filters", "No query reads these filters.", base, ids);
        break;
      }
      case "detail": {
        const q = ownQuery(component.query, ["get"], `${base}.query`, "record query");
        if (!component.titleField && component.fields.length === 0) add("blocker", "incomplete_component", "Add a title or at least one field.", `${base}.fields`, ids);
        if (q && component.query) {
          if (component.titleField) checkRowPath(q, component.query, component.titleField, `${base}.titleField`, ids);
          component.fields.forEach((field, i) => checkRowPath(q, component.query as QueryId, field.field, `${base}.fields.${i}.field`, ids));
        }
        break;
      }
      case "table": {
        const q = ownQuery(component.query, ["list"], `${base}.query`, "list query");
        const mainId = component.query;
        if (q && mainId) {
          const other = tableOfQuery.get(mainId);
          if (other) add("error", "duplicate_table_query", `Query ${mainId} already feeds table ${other}.`, `${base}.query`, ids);
          tableOfQuery.set(mainId, componentId);
        }
        if (component.columns.length === 0) add("blocker", "incomplete_component", "Add at least one column.", `${base}.columns`, ids);
        component.columns.forEach((column, i) => {
          const path = `${base}.columns.${i}`;
          if (column.from) {
            const source = doc.queries[column.from];
            if (!source) add("error", "dangling_ref", `Query ${column.from} does not exist.`, `${path}.from`, ids);
            else if (source.kind !== "lookup" && source.kind !== "aggregate") add("error", "wrong_query_kind", "A column source must be a lookup or aggregate.", `${path}.from`, ids);
            else if (source.via.parent !== mainId) add("error", "invalid_join", "A column source must join this table's query.", `${path}.from`, ids);
            else checkRowPath(source, column.from, column.field, `${path}.field`, ids);
            if (column.sortable) add("error", "unsafe_sort", "Only the table's own fields can be sortable.", `${path}.sortable`, ids);
          } else if (q && mainId) {
            checkRowPath(q, mainId, column.field, `${path}.field`, ids);
            if (column.sortable && resourceMeta(metaByConnection.get(q.connection), q.resource)?.stripeListTool) {
              add("blocker", "unsafe_sort", "Stripe lists use the order returned by Stripe. Turn off sorting for this column.", path, ids);
            }
            if (column.sortable && column.field.includes(".")) add("error", "unsafe_sort", "Sort only on the resource's own fields.", `${path}.sortable`, ids);
          }
        });
        if (q && mainId) {
          if (component.rowIdField) checkRowPath(q, mainId, component.rowIdField, `${base}.rowIdField`, ids);
          component.selection?.when?.forEach((condition, i) => checkRowPath(q, mainId, condition.field, `${base}.selection.when.${i}.field`, ids));
        }
        const action = component.batchAction;
        if (action) {
          const path = `${base}.batchAction`;
          if (q && resourceMeta(metaByConnection.get(q.connection), q.resource)?.stripeListTool) {
            add("blocker", "invalid_action", "Stripe lists are read-only. Remove the batch action.", path, ids);
          }
          if (!component.selection) add("blocker", "selection_required", "A batch action needs selectable rows.", `${base}.selection`, ids);
          if (STUDIO_RESERVED_TOOLS.includes(action.tool)) add("error", "unsafe_action_tool", `${action.tool} cannot be an action.`, `${path}.tool`, ids);
          const selectionArgs = entries(action.input).filter(([, v]) => "selection" in v).map(([name]) => name);
          if (selectionArgs.length === 0) add("blocker", "incomplete_component", "Choose the argument that receives the selected ids.", `${path}.input`, ids);
          if (selectionArgs.length > 1) add("error", "invalid_action", "Only one argument may receive the selection.", `${path}.input`, ids);
          for (const [name, value] of entries(action.input)) {
            if ("param" in value) checkParam(pageId, value.param, `${path}.input.${name}`, { componentId });
          }
          let record: StudioQuery | undefined;
          if (action.record) record = ownQuery(action.record, ["get"], `${path}.record`, "record query");
          if (action.window && !action.record) add("error", "invalid_action", "A time window needs the action's record.", `${path}.window`, ids);
          if (action.window && record && action.record) checkRowPath(record, action.record, action.window.field, `${path}.window.field`, ids);
          for (const text of [action.confirm.title, action.confirm.message ?? ""]) {
            for (const match of text.matchAll(STUDIO_CONFIRM_TOKEN_REGEX)) {
              const token = match[1] ?? "";
              if (!token.startsWith("record.")) continue;
              if (!action.record) add("error", "invalid_action", `{${token}} needs the action's record.`, `${path}.confirm`, ids);
              else if (record) checkRowPath(record, action.record, token.slice("record.".length), `${path}.confirm`, ids);
            }
          }
          const meta = connectionMeta(action.connection, path, { componentId });
          if (meta) {
            const tool = meta.tools.find((t) => t.name === action.tool);
            if (!tool) add("blocker", "tool_unavailable", `Connection "${action.connection}" does not offer ${action.tool}.`, `${path}.tool`, ids);
            const max = selectionArgs[0] ? tool?.arrayMaxItems?.[selectionArgs[0]] : undefined;
            if (max !== undefined && max < (action.maxSelected ?? STUDIO_LIMITS.maxSelection)) {
              add("blocker", "selection_over_tool_limit", `${action.tool} accepts at most ${max} ids; set maxSelected to ${max} or less.`, `${path}.maxSelected`, ids);
            }
          }
        }
        break;
      }
    }
  }
  for (const [queryId, q] of entries(doc.queries)) {
    if (doc.pages[q.pageId] && !referenced.has(queryId)) add("warning", "unused_query", `Query ${queryId} is not shown by any component.`, `queries.${queryId}`, { queryId, pageId: q.pageId });
  }

  const { reachablePageIds, disconnectedPageIds } = analyzeAppLinks(doc);
  for (const pageId of disconnectedPageIds) {
    add("warning", "disconnected_page", `No link from Home reaches "${doc.pages[pageId]?.name}".`, `pages.${pageId}`, { pageId });
  }
  return {
    issues,
    saveable: !issues.some((i) => i.severity === "error"),
    publishable: !issues.some((i) => i.severity !== "warning"),
    reachablePageIds,
    disconnectedPageIds,
    callsByPage,
  };
}

function hasColumn(meta: StudioResourceMeta, name: string): boolean {
  return meta.columns.some((c) => c.name === name);
}

/** A filter field is a column, `json_col.key`, or `include.field` through an exposed include. */
function filterFieldKnown(meta: StudioConnectionMetadata, rm: StudioResourceMeta, field: string): boolean {
  const [first = "", ...rest] = field.split(".");
  if (hasColumn(rm, first)) return true;
  const include = rm.includes.find((i) => i.name === first);
  if (!include || rest.length === 0) return false;
  const target = meta.resources.find((r) => r.resource === include.resource);
  return !target || filterFieldKnown(meta, target, rest.join("."));
}
