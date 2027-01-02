import {
  type AppAction,
  type AppDoc,
  AppDocSchema,
  type ComponentId,
  componentChildSlots,
  componentParentMap,
  isContainerComponent,
  isJoinedQuery,
  isRecordsQuery,
  type PageId,
  pageAllComponentIds,
  type QueryId,
  queryInputValues,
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
 * Pure validation and static analysis of an App document. Runs everywhere
 * (editor, daemon, Hub git pre-receive hooks) with zero I/O or network calls.
 */

export type StudioValidateContext = {
  /** Discovered metadata per connection. Fields, includes, scopes and tools are checked against it when present. */
  metadata?: readonly StudioConnectionMetadata[];
  /** Publish / release: every connection the App uses must have metadata. */
  requireMetadata?: boolean;
  /** Release check: every referenced connection slot must be declared in `doc.connections`. */
  requireConnections?: boolean;
  /** Release check: data views must provide empty/error copy. */
  requireCopy?: boolean;
  /** Installed Apps, for cross-app link checks. Unknown targets are warnings (they render disabled). */
  apps?: Readonly<Record<string, { homePageId: PageId; pages: Readonly<Record<string, { params?: Readonly<Record<string, StudioPageParam>> }>> }>>;
  /** Known Site (Web App) ids. */
  sites?: readonly string[];
};

export type StudioValidation = {
  issues: StudioIssue[];
  /** No `error` issues: a save may store it. */
  saveable: boolean;
  /** No `error` or `blocker` issues: it may be released / published. */
  publishable: boolean;
  /** Pages reachable from Home through local links (Home first). */
  reachablePageIds: PageId[];
  /** Pages no link from Home reaches (still shown in the app's own menu). */
  disconnectedPageIds: PageId[];
};

export type StaticCheckResult = {
  ok: boolean;
  releaseReady: boolean;
  issues: StudioIssue[];
  /** Plain one-line description for each error or blocker. */
  oneLineIssues: string[];
  reachablePageIds: PageId[];
  disconnectedPageIds: PageId[];
};

// ---------------------------------------------------------------------------
// Secret scanning (runs on every static check & Hub pre-receive)
// ---------------------------------------------------------------------------

const SECRET_VALUE_PATTERNS: readonly { name: string; re: RegExp }[] = [
  { name: "private key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  { name: "OpenAI/Stripe-style key", re: /\b(?:sk-(?:proj-|live-|test-)?[A-Za-z0-9_-]{16,}|pk_live_[A-Za-z0-9]{16,}|rk_live_[A-Za-z0-9]{16,})\b/ },
  { name: "GitHub token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/ },
  { name: "Slack token", re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/ },
  { name: "Google API key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { name: "AWS access key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: "Bearer token", re: /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/ },
];

const URL_CREDENTIALS_RE = /^https?:\/\/[^/\s:@]+:[^/\s@]+@/i;
const SENSITIVE_QUERY_PARAM_RE = /[?&](?:api_?key|token|access_token|secret|password|passwd|auth|bearer|client_secret)=[^&\s]+/i;

/** Scan an AppDoc for embedded secrets, API keys, private keys, or URL credentials. */
export function scanAppSecrets(doc: AppDoc): StudioIssue[] {
  const issues: StudioIssue[] = [];
  const visit = (value: unknown, path: string) => {
    if (typeof value === "string") {
      if (URL_CREDENTIALS_RE.test(value)) {
        issues.push({ severity: "error", code: "embedded_secret", message: `Remove credentials embedded in URL at ${path}.`, path });
        return;
      }
      if (/^https?:\/\//i.test(value) && SENSITIVE_QUERY_PARAM_RE.test(value)) {
        issues.push({ severity: "error", code: "embedded_secret", message: `Remove secret query parameter in URL at ${path}.`, path });
        return;
      }
      for (const pat of SECRET_VALUE_PATTERNS) {
        if (pat.re.test(value)) {
          issues.push({ severity: "error", code: "embedded_secret", message: `Remove embedded ${pat.name} at ${path}.`, path });
          return;
        }
      }
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((v, i) => visit(v, `${path}.${i}`));
      return;
    }
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        visit(v, path ? `${path}.${k}` : k);
      }
    }
  };
  visit(doc, "");
  return issues;
}

// ---------------------------------------------------------------------------
// Shared structural helpers (used by ops, merge, and runtime too)
// ---------------------------------------------------------------------------

const entries = <T extends Record<string, unknown>>(record: T) => Object.entries(record) as [Extract<keyof T, string>, T[keyof T]][];

/** Queries a component reads directly. */
export function componentQueryRefs(component: StudioComponent): QueryId[] {
  const refs: QueryId[] = [];
  if ("query" in component && component.query) refs.push(component.query);
  if (component.type === "table") {
    for (const column of component.columns) if (column.from) refs.push(column.from);
    if (component.batchAction?.record) refs.push(component.batchAction.record);
    for (const btn of component.rowButtons ?? []) if (btn.action?.record) refs.push(btn.action.record);
  } else if (component.type === "detail") {
    for (const act of component.actions ?? []) if (act.record) refs.push(act.record);
  } else if (component.type === "form") {
    if (component.record) refs.push(component.record);
  } else if (component.type === "code") {
    for (const qid of Object.values(component.sources ?? {})) refs.push(qid);
  } else if (component.type === "widget" && component.kind === "button" && component.toolAction?.record) {
    refs.push(component.toolAction.record);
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
  if (component.type === "widget" && "link" in component && component.link) {
    sites.push({ link: component.link, path: "link", rowSource: "query" in component ? component.query ?? null : null, cell: false });
  }
  if (component.type === "widget" && component.kind === "button" && component.toolAction?.after?.goTo) {
    sites.push({ link: component.toolAction.after.goTo, path: "toolAction.after.goTo", rowSource: null, cell: false });
  }
  if (component.type === "detail") {
    const row = component.query ?? null;
    component.fields.forEach((field, i) => {
      if (field.link) sites.push({ link: field.link, path: `fields.${i}.link`, rowSource: row, cell: true });
    });
    component.actions?.forEach((act, i) => {
      if (act.after?.goTo) sites.push({ link: act.after.goTo, path: `actions.${i}.after.goTo`, rowSource: row, cell: false });
    });
  }
  if (component.type === "table") {
    const row = component.query ?? null;
    component.columns.forEach((column, i) => {
      if (column.link) sites.push({ link: column.link, path: `columns.${i}.link`, rowSource: row, cell: true });
    });
    if (component.rowLink) sites.push({ link: component.rowLink, path: "rowLink", rowSource: row, cell: false });
    component.rowButtons?.forEach((button, i) => {
      if (button.link) sites.push({ link: button.link, path: `rowButtons.${i}.link`, rowSource: row, cell: false });
      if (button.action?.after?.goTo) sites.push({ link: button.action.after.goTo, path: `rowButtons.${i}.action.after.goTo`, rowSource: row, cell: false });
    });
  }
  if (component.type === "form" && component.after?.goTo) {
    sites.push({ link: component.after.goTo, path: "after.goTo", rowSource: component.record ?? null, cell: false });
  }
  return sites;
}

/** Local page a link targets (a `page` link, or an `app` link back into this App). */
export function localLinkTarget(doc: AppDoc, link: StudioLink): PageId | null {
  if (link.kind === "page") return link.pageId;
  if (link.kind === "app" && link.appId === doc.id) return link.pageId ?? doc.homePageId;
  return null;
}

/** The page that holds a component (directly or inside any container), if any. */
export function pageOfComponent(doc: AppDoc, componentId: ComponentId): PageId | null {
  return componentParentMap(doc).get(componentId)?.parent.pageId ?? null;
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
    return q && isJoinedQuery(q) ? q.via.parent : null;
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

/** Local pages reachable from Home by following links on reachable pages (including inside containers). */
export function analyzeAppLinks(doc: AppDoc): { reachablePageIds: PageId[]; disconnectedPageIds: PageId[] } {
  const reachable: PageId[] = [];
  const seen = new Set<PageId>();
  const queue: PageId[] = doc.pages[doc.homePageId] ? [doc.homePageId] : [];
  for (const id of queue) seen.add(id);
  while (queue.length > 0) {
    const pageId = queue.shift() as PageId;
    reachable.push(pageId);
    for (const componentId of pageAllComponentIds(doc, pageId)) {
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

/** Placeholders used in action confirm text. */
export const STUDIO_CONFIRM_TOKEN_REGEX = /\{\{?(count|record\.[A-Za-z0-9_.]+)\}?\}/g;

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

  // Always scan for embedded secrets.
  for (const secretIssue of scanAppSecrets(doc)) issues.push(secretIssue);

  const metaByConnection = new Map((ctx.metadata ?? []).map((m) => [m.connection, m]));
  const missingMetaReported = new Set<string>();
  const missingSlotReported = new Set<string>();
  const connectionMeta = (connection: string, path: string, ids: { componentId?: ComponentId; queryId?: QueryId }) => {
    if (ctx.requireConnections && !doc.connections?.[connection] && !missingSlotReported.has(connection)) {
      missingSlotReported.add(connection);
      add("blocker", "undeclared_connection", `Declare connection "${connection}" in app connections.`, path, ids);
    }
    const meta = metaByConnection.get(connection);
    if (!meta && ctx.requireMetadata && !missingMetaReported.has(connection)) {
      missingMetaReported.add(connection);
      add("blocker", "metadata_missing", `Refresh fields for connection "${connection}" before publishing.`, path, ids);
    }
    return meta;
  };
  const resourceMeta = (meta: StudioConnectionMetadata | undefined, resource: string) =>
    meta?.resources.find((r) => r.resource === resource);

  // Check declared connections count & structure.
  const connEntries = Object.entries(doc.connections ?? {});
  if (connEntries.length > STUDIO_LIMITS.maxConnections) {
    add("error", "too_many_connections", `An App can use at most ${STUDIO_LIMITS.maxConnections} connections.`, "connections");
  }

  // --- pages, containers, and placement ------------------------------------
  const pageIds = Object.keys(doc.pages) as PageId[];
  if (!doc.pages[doc.homePageId]) add("error", "dangling_ref", `Home page ${doc.homePageId} does not exist.`, "homePageId");
  if (pageIds.length > STUDIO_LIMITS.maxPages) add("error", "too_many_pages", `An App has at most ${STUDIO_LIMITS.maxPages} pages.`, "pages");

  const placement = new Map<ComponentId, PageId>();
  const pageCount = new Map<PageId, number>();

  const walkContainer = (pageId: PageId, containerId: ComponentId, c: StudioComponent, depth: number, ancestors: Set<ComponentId>) => {
    if (depth > STUDIO_LIMITS.maxContainerDepth) {
      add("error", "container_too_deep", `Containers can be nested at most ${STUDIO_LIMITS.maxContainerDepth} levels deep.`, `components.${containerId}`, { pageId, componentId: containerId });
      return;
    }
    const slots = componentChildSlots(c);
    slots.forEach((slot, sIdx) => {
      slot.children.forEach((childId, i) => {
        const path = slot.slotId ? `components.${containerId}.${c.type === "tabs" ? "tabs" : "columns"}.${sIdx}.children.${i}` : `components.${containerId}.children.${i}`;
        if (ancestors.has(childId)) {
          add("error", "container_cycle", `Component ${childId} cannot be placed inside itself.`, path, { pageId, componentId: childId });
          return;
        }
        if (!doc.components[childId]) {
          add("error", "dangling_ref", `Component ${childId} does not exist.`, path, { pageId });
          return;
        }
        if (placement.has(childId)) {
          add("error", "duplicate_component", `Component ${childId} is placed twice.`, path, { pageId, componentId: childId });
          return;
        }
        placement.set(childId, pageId);
        pageCount.set(pageId, (pageCount.get(pageId) ?? 0) + 1);
        const child = doc.components[childId]!;
        if (isContainerComponent(child)) {
          const nextAnc = new Set(ancestors);
          nextAnc.add(childId);
          walkContainer(pageId, childId, child, depth + 1, nextAnc);
        }
      });
    });
  };

  for (const [pageId, page] of entries(doc.pages)) {
    page.components.forEach((componentId, i) => {
      const path = `pages.${pageId}.components.${i}`;
      if (!doc.components[componentId]) add("error", "dangling_ref", `Component ${componentId} does not exist.`, path, { pageId });
      else if (placement.has(componentId)) add("error", "duplicate_component", `Component ${componentId} is placed twice.`, path, { pageId, componentId });
      else {
        placement.set(componentId, pageId);
        pageCount.set(pageId, (pageCount.get(pageId) ?? 0) + 1);
        const c = doc.components[componentId]!;
        if (isContainerComponent(c)) walkContainer(pageId, componentId, c, 1, new Set([componentId]));
      }
    });
    if ((pageCount.get(pageId) ?? 0) > STUDIO_LIMITS.maxComponentsPerPage) {
      add("error", "too_many_components", `A page can hold up to ${STUDIO_LIMITS.maxComponentsPerPage} components.`, `pages.${pageId}.components`, { pageId });
    }
    if (page.returnTo && !doc.pages[page.returnTo]) {
      add("error", "dangling_ref", `Back target ${page.returnTo} does not exist.`, `pages.${pageId}.returnTo`, { pageId });
    }
    if (pageId === doc.homePageId) {
      const required = entries(page.params ?? {}).filter(([, p]) => p.required !== false).map(([name]) => name);
      if (required.length > 0) add("blocker", "home_requires_params", `Home cannot require params (${required.join(", ")}).`, `pages.${pageId}.params`, { pageId });
    }
  }
  // Check for disconnected container cycles among unplaced components too.
  for (const [componentId, comp] of entries(doc.components)) {
    if (!placement.has(componentId)) {
      if (isContainerComponent(comp)) {
        const visited = new Set<ComponentId>([componentId]);
        const stack = [...componentChildSlots(comp).flatMap((s) => s.children)];
        let hasCycle = false;
        while (stack.length > 0) {
          const cur = stack.pop()!;
          if (cur === componentId) { hasCycle = true; break; }
          if (visited.has(cur)) continue;
          visited.add(cur);
          const child = doc.components[cur];
          if (child && isContainerComponent(child)) stack.push(...componentChildSlots(child).flatMap((s) => s.children));
        }
        if (hasCycle) {
          add("error", "container_cycle", `Component ${componentId} is part of a container cycle.`, `components.${componentId}`, { componentId });
        }
      }
      add("error", "unplaced_component", `Component ${componentId} is not on any page.`, `components.${componentId}`, { componentId });
    }
  }

  // Definitions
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
  const checkQueryValue = (pageId: PageId, value: StudioQueryValue, op: StudioFilterOp | undefined, path: string, queryId?: QueryId) => {
    if ("param" in value) checkParam(pageId, value.param, path, { ...(queryId ? { queryId } : {}) });
    if ("input" in value) {
      const input = doc.components[value.input];
      if (!input || !studioInputKeys(input).length) add("error", "dangling_ref", `Filter input ${value.input} does not exist.`, path, { pageId, ...(queryId ? { queryId } : {}) });
      else if (placement.get(value.input) !== pageId) add("error", "cross_page_ref", `Filter input ${value.input} is on another page.`, path, { pageId, ...(queryId ? { queryId } : {}) });
      else if (!studioInputKeys(input).includes(value.key)) add("error", "dangling_ref", `Filter input has no field "${value.key}".`, path, { pageId, ...(queryId ? { queryId } : {}) });
      else if (input.type === "widget") {
        if (queryId && "query" in input && input.query === queryId) add("error", "input_cycle", "A choice control cannot filter its own options query.", path, { pageId, queryId });
        if (op && input.kind === "multiselect" && op !== "in") add("error", "invalid_filter", "A multiselect needs an in filter.", path, { pageId, ...(queryId ? { queryId } : {}) });
        if (op && (input.kind === "checkbox" || input.kind === "switch") && !["eq", "neq", "in"].includes(op)) {
          add("error", "invalid_filter", "A boolean control needs eq, neq or in.", path, { pageId, ...(queryId ? { queryId } : {}) });
        }
      }
    }
  };

  /** Check a field path read from rows of `q`. */
  const checkRowPath = (q: StudioQuery, queryId: QueryId, field: string, path: string, ids: { pageId?: PageId; componentId?: ComponentId }) => {
    const at = { ...ids, queryId };
    if (q.kind === "tool" || q.kind === "script") {
      if (!STUDIO_FIELD_PATH_REGEX.test(field)) add("error", "invalid_path", `"${field}" is not a field path.`, path, at);
      return;
    }
    if (q.kind === "aggregate") {
      if ((q.via ? field !== q.via.field : true) && !q.metrics.includes(field)) {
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

  // --- queries (sources) ----------------------------------------------------
  for (const [queryId, q] of entries(doc.queries)) {
    const base = `queries.${queryId}`;
    const at = { queryId, pageId: q.pageId };
    if (!doc.pages[q.pageId]) {
      add("error", "dangling_ref", `Query page ${q.pageId} does not exist.`, `${base}.pageId`, { queryId });
      continue;
    }
    for (const ref of queryInputValues(q)) {
      checkQueryValue(q.pageId, ref.value, ref.op, `${base}.${ref.path}`, queryId);
    }
    if (q.kind === "tool") {
      const meta = connectionMeta(q.connection, base, { queryId });
      if (meta) {
        const tool = meta.tools.find((t) => t.name === q.tool);
        if (!tool) add("blocker", "tool_unavailable", `Connection "${q.connection}" does not offer ${q.tool}.`, `${base}.tool`, at);
        else if (tool.readOnlyHint === false) add("error", "unsafe_source_tool", `Source tool "${q.tool}" is not read-only.`, `${base}.tool`, at);
      }
      continue;
    }
    if (q.kind === "script") {
      continue;
    }
    studioQueryFilters(q).forEach((filter, i) => {
      if (filter.op === "is_null" && !("const" in filter.value && typeof filter.value.const === "boolean")) {
        add("error", "invalid_filter", "is_null takes a constant true or false.", `${base}.filters.${i}.value`, at);
      }
    });
    if (q.kind === "get") {
      if ("const" in q.id && (q.id.const === null || Array.isArray(q.id.const) || q.id.const === "")) {
        add("error", "invalid_value", "A record id must be one non-empty value.", `${base}.id`, at);
      }
    }
    if (q.kind === "list" && q.sort?.field.includes(".")) add("error", "unsafe_sort", "Sort only on the resource's own fields.", `${base}.sort.field`, at);
    if (isJoinedQuery(q)) {
      const parent = doc.queries[q.via.parent];
      if (!parent) add("error", "dangling_ref", `Parent query ${q.via.parent} does not exist.`, `${base}.via.parent`, at);
      else if (parent.pageId !== q.pageId) add("error", "cross_page_ref", "A joined query must be on its parent's page.", `${base}.via.parent`, at);
      else if (parent.kind !== "list") add("error", "invalid_join", "A joined query's parent must be a list query (one level, no chains or cycles).", `${base}.via.parent`, at);
      else checkRowPath(parent, q.via.parent, q.via.parentField, `${base}.via.parentField`, { pageId: q.pageId });
      if (!STUDIO_FIELD_PATH_REGEX.test(q.via.field) || q.via.field.split(".").length > 2) {
        add("error", "invalid_path", "Join field must be a column or include.column.", `${base}.via.field`, at);
      }
    }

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
        if (isJoinedQuery(q) && !filterFieldKnown(meta, rm, q.via.field)) {
          add("blocker", "unknown_field", `"${q.via.field}" is not a filterable field of ${q.resource}.`, `${base}.via.field`, at);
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

  // --- declared app actions ------------------------------------------------
  const declaredActions = entries(doc.actions ?? {});
  if (declaredActions.length > STUDIO_LIMITS.maxActions) {
    add("error", "too_many_actions", `An App can declare at most ${STUDIO_LIMITS.maxActions} actions.`, "actions");
  }
  const hasDynamicActionPart = Object.values(doc.components).some((c) => c.type === "blocks" || c.type === "code");
  const checkAction = (
    action: AppAction,
    path: string,
    opts: { pageId?: PageId; componentId?: ComponentId; rowSource?: QueryId | null; allowForm?: ReadonlySet<string>; allowDynamicInputs?: boolean },
  ) => {
    const ids = { ...(opts.pageId ? { pageId: opts.pageId } : {}), ...(opts.componentId ? { componentId: opts.componentId } : {}) };
    if (STUDIO_RESERVED_TOOLS.includes(action.tool)) {
      add("error", "unsafe_action_tool", `${action.tool} cannot be an action.`, `${path}.tool`, ids);
    }
    for (const [name, value] of Object.entries(action.input)) {
      const valuePath = `${path}.input.${name}`;
      if ("param" in value && opts.pageId) checkParam(opts.pageId, value.param, valuePath, ids);
      if ("input" in value && opts.pageId) checkQueryValue(opts.pageId, value, undefined, valuePath);
      if ("row" in value) {
        if (!opts.rowSource) {
          if (!opts.allowDynamicInputs) {
            add("error", "row_outside_row_context", "Only row or detail actions can read row fields.", valuePath, ids);
          }
        } else {
          const src = doc.queries[opts.rowSource];
          if (src) checkRowPath(src, opts.rowSource, value.row, valuePath, ids);
        }
      }
      if ("form" in value && !opts.allowDynamicInputs && (!opts.allowForm || !opts.allowForm.has(value.form))) {
        add("error", "invalid_action", `Form field "${value.form}" does not exist.`, valuePath, ids);
      }
      if ("selection" in value) {
        add("error", "invalid_action", "Selection input is only allowed in a table batch action.", valuePath, ids);
      }
    }
    const meta = connectionMeta(action.connection, path, ids);
    if (meta) {
      const tool = meta.tools.find((t) => t.name === action.tool);
      if (!tool) add("blocker", "tool_unavailable", `Connection "${action.connection}" does not offer ${action.tool}.`, `${path}.tool`, ids);
    }
  };
  for (const [actId, act] of declaredActions) {
    checkAction(act, `actions.${actId}`, { allowDynamicInputs: hasDynamicActionPart });
  }

  // --- links ----------------------------------------------------------------
  const checkLink = (pageId: PageId, componentId: ComponentId, site: StudioLinkSite, base: string) => {
    const path = `${base}.${site.path}`;
    const ids = { pageId, componentId };
    const { link } = site;
    if ((link.kind === "mailto" || link.kind === "tel") && !site.cell) {
      add("error", "link_not_allowed", `${link.kind} links only sit on a cell or detail field.`, path, ids);
      return;
    }
    if (link.kind === "record") {
      connectionMeta(link.connection, path, ids);
      if ("param" in link.id) checkParam(pageId, link.id.param, `${path}.id`, { componentId });
      if ("row" in link.id) {
        const source = site.rowSource ? doc.queries[site.rowSource] : undefined;
        if (!site.rowSource) add("error", "row_outside_row_context", "Only links on a row or record can read row fields.", `${path}.id`, ids);
        else if (source) checkRowPath(source, site.rowSource, link.id.row, `${path}.id`, ids);
      }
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
      if (link.hubAppId) return; // Shared app addressed by hubAppId — resolved on teammates' computers.
      const app = link.appId ? ctx.apps?.[link.appId] : undefined;
      if (!ctx.apps) return;
      if (!app) {
        add("warning", "link_target_unknown", `App ${link.appId ?? "(unknown)"} is not installed; the link renders disabled.`, path, ids);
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

  // --- components -----------------------------------------------------------
  const referenced = new Set<QueryId>();
  const inputsRead = new Set<ComponentId>();
  for (const q of Object.values(doc.queries)) {
    for (const ref of queryInputValues(q)) if ("input" in ref.value) inputsRead.add(ref.value.input);
    if (isJoinedQuery(q)) referenced.add(q.via.parent);
  }
  const tableOfQuery = new Map<QueryId, ComponentId>();

  for (const [componentId, component] of entries(doc.components)) {
    const pageId = placement.get(componentId);
    if (!pageId) continue;
    const base = `components.${componentId}`;
    const ids = { pageId, componentId };
    for (const ref of componentQueryRefs(component)) referenced.add(ref);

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

    if (component.type === "widget" || component.type === "custom" || component.type === "media") {
      const queryId = "query" in component ? component.query : undefined;
      const bindings = studioFieldBindings(component);
      if (queryId || bindings.length) {
        const allowedKinds: readonly StudioQuery["kind"][] =
          component.type === "widget" && (component.kind === "stat" || component.kind === "progress")
            ? ["list", "get", "tool", "script", "aggregate"]
            : ["list", "get", "tool", "script"];
        const q = ownQuery(queryId, allowedKinds, `${base}.query`, "list or record query");
        if (q?.kind === "aggregate" && q.via) {
          add("error", "wrong_query_kind", "Joined aggregate queries can only feed a table column; omit `via` for a page-level metric aggregate.", `${base}.query`, ids);
        }
        if (q && queryId) {
          for (const [key, field] of bindings) checkRowPath(q, queryId, field, `${base}.${key}`, ids);
        }
      }
    }

    switch (component.type) {
      case "section":
      case "dialog":
        break;
      case "tabs": {
        const seenTab = new Set<string>();
        component.tabs.forEach((t, i) => {
          if (seenTab.has(t.id)) add("error", "duplicate_key", `Tab id "${t.id}" is used twice.`, `${base}.tabs.${i}.id`, ids);
          seenTab.add(t.id);
        });
        break;
      }
      case "columns": {
        const seenCol = new Set<string>();
        component.columns.forEach((col, i) => {
          if (seenCol.has(col.id)) add("error", "duplicate_key", `Column panel id "${col.id}" is used twice.`, `${base}.columns.${i}.id`, ids);
          seenCol.add(col.id);
        });
        break;
      }
      case "code": {
        for (const [name, qid] of Object.entries(component.sources ?? {})) {
          ownQuery(qid, ["list", "get", "tool", "script", "lookup", "aggregate"], `${base}.sources.${name}`, "source");
        }
        (component.actions ?? []).forEach((actId, i) => {
          if (!doc.actions?.[actId]) add("error", "dangling_ref", `Declared action ${actId} does not exist.`, `${base}.actions.${i}`, ids);
        });
        if (!component.html && !component.js) {
          add("blocker", "incomplete_component", "Add HTML or JS for this code part.", base, ids);
        }
        break;
      }
      case "blocks": {
        ownQuery(component.query, ["script"], `${base}.query`, "script query");
        break;
      }
      case "form": {
        connectionMeta(component.connection, base, ids);
        if (STUDIO_RESERVED_TOOLS.includes(component.tool)) {
          add("error", "unsafe_action_tool", `${component.tool} cannot be a form target.`, `${base}.tool`, ids);
        }
        if (component.record) ownQuery(component.record, ["get", "tool", "script"], `${base}.record`, "record query");
        if (component.fields.length === 0) add("blocker", "incomplete_component", "Add at least one form field.", `${base}.fields`, ids);
        const seenNames = new Set<string>();
        const seenIds = new Set<string>();
        component.fields.forEach((f, i) => {
          if (seenIds.has(f.id)) add("error", "duplicate_key", `Form field id "${f.id}" is used twice.`, `${base}.fields.${i}.id`, ids);
          seenIds.add(f.id);
          if (seenNames.has(f.name)) add("error", "duplicate_key", `Form field "${f.name}" is used twice.`, `${base}.fields.${i}.name`, ids);
          seenNames.add(f.name);
          if ((f.input === "select" || f.input === "multiselect") && !f.options?.length && !f.lookup) {
            add("blocker", "incomplete_component", `Add options for "${f.label}".`, `${base}.fields.${i}.options`, ids);
          }
          if (f.input === "record" && !f.lookup) {
            add("blocker", "incomplete_component", `Choose a lookup resource for "${f.label}".`, `${base}.fields.${i}.lookup`, ids);
          }
          if (f.lookup) connectionMeta(f.lookup.connection, `${base}.fields.${i}.lookup`, ids);
        });
        for (const [k, v] of Object.entries(component.fixedInput ?? {})) {
          if ("param" in v) checkParam(pageId, v.param, `${base}.fixedInput.${k}`, ids);
          if ("row" in v) {
            if (!component.record) add("error", "row_outside_row_context", "Row values in a form need a record query.", `${base}.fixedInput.${k}`, ids);
            else {
              const rec = doc.queries[component.record];
              if (rec) checkRowPath(rec, component.record, v.row, `${base}.fixedInput.${k}`, ids);
            }
          }
        }
        break;
      }
      case "recordHistory":
      case "recordComments": {
        connectionMeta(component.connection, base, ids);
        if (component.query) ownQuery(component.query, ["get", "tool", "script"], `${base}.query`, "record query");
        if (component.recordId && "param" in component.recordId) checkParam(pageId, component.recordId.param, `${base}.recordId`, ids);
        break;
      }
      case "media": {
        if (component.query && !component.valueField) add("blocker", "incomplete_component", "Choose a value field.", `${base}.valueField`, ids);
        if (!component.query && !component.src) add("blocker", "incomplete_component", "Add an HTTPS URL or bind a query.", `${base}.src`, ids);
        break;
      }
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
            if (component.action === "tool") {
              if (!component.toolAction && !component.actionId) needs("toolAction", "Choose an action for this button.");
              if (component.actionId && !doc.actions?.[component.actionId]) add("error", "dangling_ref", `Action ${component.actionId} does not exist.`, `${base}.actionId`, ids);
              if (component.toolAction) checkAction(component.toolAction, `${base}.toolAction`, { pageId, componentId });
            }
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
            if (ctx.requireCopy && (component.kind === "list" || component.kind === "cards" || component.kind === "kanban")) {
              if (!component.emptyText?.trim()) needs("emptyText", `Add empty-state wording for ${component.label}.`);
            }
            break;
          case "calendar":
          case "timeline":
          case "recordTabs":
          case "accordion":
          case "tagList":
          case "jsonExplorer":
          case "codeViewer": {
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
            if (bound && !component.valueField) needs("valueField", "Choose a value field.");
            if (!bound && component.kind !== "stat" && component.kind !== "progress" && !component.text?.trim()) needs("text", "Enter text or bind a query.");
            if (!bound && (component.kind === "stat" || component.kind === "progress") && component.value === undefined && !component.text?.trim()) needs("value", "Enter a value or bind a query.");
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
        const q = ownQuery(component.query, ["get", "tool", "script"], `${base}.query`, "record query");
        if (!component.titleField && component.fields.length === 0) add("blocker", "incomplete_component", "Add a title or at least one field.", `${base}.fields`, ids);
        if (q && component.query) {
          if (component.titleField) checkRowPath(q, component.query, component.titleField, `${base}.titleField`, ids);
          component.fields.forEach((field, i) => checkRowPath(q, component.query as QueryId, field.field, `${base}.fields.${i}.field`, ids));
        }
        component.actions?.forEach((act, i) => checkAction(act, `${base}.actions.${i}`, { pageId, componentId, rowSource: component.query ?? null }));
        if (ctx.requireCopy && !component.emptyText?.trim()) {
          add("blocker", "missing_copy", "Add empty-state wording for this detail view.", `${base}.emptyText`, ids);
        }
        break;
      }
      case "table": {
        const q = ownQuery(component.query, ["list", "tool", "script"], `${base}.query`, "list query");
        const mainId = component.query;
        if (q && mainId && q.kind === "list") {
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
            else if (!source.via || source.via.parent !== mainId) add("error", "invalid_join", "A column source must join this table's query.", `${path}.from`, ids);
            else checkRowPath(source, column.from, column.field, `${path}.field`, ids);
            if (column.sortable) add("error", "unsafe_sort", "Only the table's own fields can be sortable.", `${path}.sortable`, ids);
          } else if (q && mainId) {
            checkRowPath(q, mainId, column.field, `${path}.field`, ids);
            if (column.sortable && isRecordsQuery(q) && resourceMeta(metaByConnection.get(q.connection), q.resource)?.stripeListTool) {
              add("blocker", "unsafe_sort", "Stripe lists use the order returned by Stripe. Turn off sorting for this column.", path, ids);
            }
            if (column.sortable && column.field.includes(".")) add("error", "unsafe_sort", "Sort only on the resource's own fields.", `${path}.sortable`, ids);
          }
        });
        component.rowButtons?.forEach((btn, i) => {
          if (btn.action) checkAction(btn.action, `${base}.rowButtons.${i}.action`, { pageId, componentId, rowSource: mainId ?? null });
          if (q && mainId) {
            btn.when?.forEach((condition, ci) => checkRowPath(q, mainId, condition.field, `${base}.rowButtons.${i}.when.${ci}.field`, ids));
            btn.action?.when?.forEach((condition, ci) => checkRowPath(q, mainId, condition.field, `${base}.rowButtons.${i}.action.when.${ci}.field`, ids));
          }
        });
        if (q && mainId) {
          if (component.rowIdField) checkRowPath(q, mainId, component.rowIdField, `${base}.rowIdField`, ids);
          component.selection?.when?.forEach((condition, i) => checkRowPath(q, mainId, condition.field, `${base}.selection.when.${i}.field`, ids));
        }
        if (ctx.requireCopy && !component.emptyText?.trim()) {
          add("blocker", "missing_copy", `Add empty-state wording for table "${component.title ?? componentId}".`, `${base}.emptyText`, ids);
        }
        const action = component.batchAction;
        if (action) {
          const path = `${base}.batchAction`;
          if (q && isRecordsQuery(q) && resourceMeta(metaByConnection.get(q.connection), q.resource)?.stripeListTool) {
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
  };
}

/**
 * Complete static check for an AppDoc (schema, links, bindings, containers,
 * empty/error copy, and no secrets). Runs everywhere including Hub git hooks.
 */
export function staticCheckApp(raw: unknown, ctx: StudioValidateContext = {}): StaticCheckResult {
  const parsed = AppDocSchema.safeParse(raw);
  if (!parsed.success) {
    const issues: StudioIssue[] = parsed.error.issues.map((i) => ({
      severity: "error",
      code: "schema",
      message: i.message,
      path: i.path.map(String).join("."),
    }));
    return {
      ok: false,
      releaseReady: false,
      issues,
      oneLineIssues: issues.map((i) => (i.path ? `${i.path}: ${i.message}` : i.message)),
      reachablePageIds: [],
      disconnectedPageIds: [],
    };
  }
  const v = validateApp(parsed.data, ctx);
  const oneLineIssues = v.issues
    .filter((i) => i.severity !== "warning")
    .map((i) => (i.path ? `${i.path}: ${i.message}` : i.message));
  return {
    ok: v.saveable,
    releaseReady: v.publishable,
    issues: v.issues,
    oneLineIssues,
    reachablePageIds: v.reachablePageIds,
    disconnectedPageIds: v.disconnectedPageIds,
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
