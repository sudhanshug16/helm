import { HelmError } from "@helm/core";
import {
  APP_SCHEMA_VERSION,
  type AppAction,
  type AppDoc,
  AppDocSchema,
  type AppFormField,
  type AppId,
  type AppsAutoPageInput,
  type AppsAutoPageResult,
  type AppSummary,
  canonicalAppDoc,
  type ComponentId,
  deterministicItemId,
  type ItemId,
  newStudioId,
  type PageId,
  type QueryId,
  STUDIO_LIMITS,
  STUDIO_METADATA_TOOL,
  type StudioColumn,
  type StudioComponent,
  type StudioDetailField,
  type StudioFilterInput,
  type StudioFormat,
  type StudioQuery,
  type StudioQueryFilter,
} from "@helm/protocol";
import { decodeMcpResult } from "../automations/runner";
import type { McpToolInfo } from "../tools/mcp-client";
import { AppMcpDoorError, callAppMcpTool, type AppMcpTarget } from "./mcp-door";
import { toAppSummary } from "./store-service";
import { toolUiMeta } from "./schema-watch";
import { classifyMcpFailure, extractStructuredError, runAppPage, type SourcesRuntimeDeps } from "./sources";

type RecordTab = { id: ItemId; label: string; children: ComponentId[] };

export interface DescribedColumn {
  name: string;
  type: string;
  references?: { resource: string; labelField?: string };
}

export interface DescribedReverseRelation {
  name: string;
  resource: string;
  foreignKey: string;
  label?: string;
}

export interface DescribedResource {
  resource: string;
  label: string;
  columns: DescribedColumn[];
  listColumns: string[];
  enums: Record<string, string[]>;
  includes: { name: string; resource: string }[];
  reverseRelations: DescribedReverseRelation[];
  scopes: string[];
  actions: string[];
}

function humanize(name: string): string {
  const words = name.replace(/[_-]+/g, " ").trim();
  if (!words) return name;
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function singularize(resource: string): string {
  if (resource.endsWith("ies")) return `${resource.slice(0, -3)}y`;
  if (resource.endsWith("s") && resource.length > 2) return resource.slice(0, -1);
  return resource;
}

function formatForColumn(col: DescribedColumn, enums: Record<string, string[]>): StudioFormat {
  if (enums[col.name]?.length) return "badge";
  const t = col.type.toLowerCase();
  if (t.includes("timestamp") || t.includes("datetime")) return "datetime";
  if (t === "date") return "date";
  if (t.includes("int") || t.includes("num") || t.includes("dec") || t.includes("float")) return "number";
  if (col.name === "id" || col.name.endsWith("_number")) return "mono";
  return "text";
}

function parseDescribedResource(raw: unknown, resource: string): DescribedResource | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const rawCols = Array.isArray(obj.columns) ? obj.columns : [];
  const columns: DescribedColumn[] = rawCols
    .filter((c): c is Record<string, unknown> => Boolean(c && typeof c === "object" && typeof (c as Record<string, unknown>).name === "string"))
    .map((c) => {
      const ref = c.references && typeof c.references === "object" ? (c.references as Record<string, unknown>) : undefined;
      return {
        name: String(c.name),
        type: typeof c.type === "string" ? c.type : "varchar",
        ...(ref && typeof ref.resource === "string"
          ? { references: { resource: ref.resource, ...(typeof ref.labelField === "string" ? { labelField: ref.labelField } : {}) } }
          : {}),
      };
    });
  if (columns.length === 0) return null;

  const listColumns = Array.isArray(obj.listColumns)
    ? (obj.listColumns as unknown[]).filter((x): x is string => typeof x === "string" && columns.some((c) => c.name === x))
    : columns.filter((c) => c.name !== "id" && !c.name.endsWith("_url") && c.type !== "text").slice(0, 7).map((c) => c.name);

  const enums: Record<string, string[]> = {};
  if (obj.enums && typeof obj.enums === "object" && !Array.isArray(obj.enums)) {
    for (const [k, v] of Object.entries(obj.enums as Record<string, unknown>)) {
      if (Array.isArray(v)) enums[k] = v.filter((x): x is string => typeof x === "string");
    }
  }

  const includes = Array.isArray(obj.includes)
    ? (obj.includes as unknown[])
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && typeof (x as Record<string, unknown>).name === "string" && typeof (x as Record<string, unknown>).resource === "string"))
        .map((x) => ({ name: String(x.name), resource: String(x.resource) }))
    : [];

  const reverseRelations: DescribedReverseRelation[] = Array.isArray(obj.reverseRelations)
    ? (obj.reverseRelations as unknown[])
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === "object" && typeof (x as Record<string, unknown>).resource === "string" && typeof (x as Record<string, unknown>).foreignKey === "string"))
        .map((x) => ({
          name: typeof x.name === "string" ? x.name : String(x.resource),
          resource: String(x.resource),
          foreignKey: String(x.foreignKey),
          ...(typeof x.label === "string" ? { label: x.label } : {}),
        }))
    : [];

  const scopes = Array.isArray(obj.scopes) ? (obj.scopes as unknown[]).filter((x): x is string => typeof x === "string") : [];
  const actions = Array.isArray(obj.actions)
    ? (obj.actions as unknown[]).flatMap((x) => {
        if (typeof x === "string") return [x];
        if (x && typeof x === "object" && typeof (x as Record<string, unknown>).name === "string") return [String((x as Record<string, unknown>).name)];
        return [];
      })
    : [];

  return {
    resource,
    label: typeof obj.label === "string" && obj.label.trim() ? obj.label.trim() : humanize(resource),
    columns,
    listColumns: listColumns.length > 0 ? listColumns : columns.slice(0, 6).map((c) => c.name),
    enums,
    includes,
    reverseRelations,
    scopes,
    actions,
  };
}

/**
 * Build declarative `AppFormField[]` from any MCP tool's JSON Schema (`inputSchema`),
 * enriching with `_meta.ui.lookupResource`, resource foreign-key references, and `*_id` heuristics.
 */
export function buildFormFieldsFromTool(
  tool: McpToolInfo,
  connection: string,
  opts: {
    knownResources?: readonly string[];
    references?: ReadonlyMap<string, { resource: string; labelField?: string }>;
  } = {},
): AppFormField[] {
  const schema = tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : {};
  const props = schema.properties && typeof schema.properties === "object" ? (schema.properties as Record<string, Record<string, unknown>>) : {};
  const requiredSet = new Set(
    Array.isArray(schema.required) ? (schema.required as unknown[]).filter((r): r is string => typeof r === "string") : [],
  );
  const uiMeta = toolUiMeta(tool);
  const knownResources = new Set(opts.knownResources ?? []);
  const fields: AppFormField[] = [];

  for (const [name, prop] of Object.entries(props)) {
    if (name === "idempotency_key" || name === "idempotencyKey") continue;
    if (fields.length >= STUDIO_LIMITS.maxFormFields) break;
    if (!prop || typeof prop !== "object") continue;

    const label = typeof prop.title === "string" && prop.title.trim() ? prop.title.trim().slice(0, 80) : humanize(name);
    const help = typeof prop.description === "string" && prop.description.trim() ? prop.description.trim().slice(0, 300) : undefined;
    const required = requiredSet.has(name) ? true : undefined;

    // Determine lookup target for record id pickers
    const explicitLookup = uiMeta.lookupResource?.[name] ?? opts.references?.get(name);
    let lookupResource = explicitLookup?.resource;
    let lookupLabelField = explicitLookup?.labelField ?? "name";
    if (!lookupResource && name.endsWith("_id")) {
      const stem = name.slice(0, -3);
      const plural = `${stem}s`;
      if (knownResources.has(plural)) lookupResource = plural;
      else if (knownResources.has(stem)) lookupResource = stem;
    }

    const mediaType = typeof prop.contentMediaType === "string" ? prop.contentMediaType : undefined;
    const enumVals = Array.isArray(prop.enum)
      ? (prop.enum as unknown[]).filter((v): v is string | number => typeof v === "string" || typeof v === "number")
      : undefined;
    const typeVal = Array.isArray(prop.type) ? prop.type.find((t) => t !== "null") : prop.type;
    const format = typeof prop.format === "string" ? prop.format : undefined;
    const maxLen = typeof prop.maxLength === "number" ? prop.maxLength : undefined;

    let input: AppFormField["input"] = "text";
    if (lookupResource) input = "record";
    else if (mediaType?.startsWith("image/")) input = "photo";
    else if (mediaType) input = "file";
    else if (enumVals && enumVals.length > 0) input = "select";
    else if (typeVal === "boolean") input = "boolean";
    else if (typeVal === "integer" || typeVal === "number") input = "number";
    else if (format === "date") input = "date";
    else if (format === "date-time") input = "datetime";
    else if (maxLen !== undefined && maxLen > 200) input = "textarea";

    const defaultVal =
      typeof prop.default === "string" || typeof prop.default === "number" || typeof prop.default === "boolean"
        ? prop.default
        : undefined;

    fields.push({
      id: deterministicItemId("fld", `auto:form:${tool.name}:${name}`),
      name,
      label,
      input,
      ...(required ? { required } : {}),
      ...(help ? { help } : {}),
      ...(defaultVal !== undefined ? { defaultValue: defaultVal } : {}),
      ...(input === "select" && enumVals
        ? { options: enumVals.map((v) => ({ label: humanize(String(v)), value: v })) }
        : {}),
      ...(input === "record" && lookupResource
        ? { lookup: { connection, resource: lookupResource, labelField: lookupLabelField, valueField: "id" } }
        : {}),
      ...(mediaType ? { accept: mediaType } : {}),
    });
  }

  return fields;
}

/**
 * Build a declarative, valid `AppDoc` containing one auto-generated page (`list`, `detail`, or `form`)
 * for a resource. Works both when the server implements `schema_describe` + `records_*` and when
 * it is a plain MCP server that only exposes `tools/list`.
 */
export function buildAutoPageDoc(opts: {
  connection: string;
  connectionName: string;
  resource: string;
  kind: "list" | "detail" | "form";
  described: DescribedResource | null;
  tools: readonly McpToolInfo[];
  knownResources?: readonly string[];
  /** Pass `freshIds: true` when promoting into a real saved app page. */
  freshIds?: boolean;
}): { doc: AppDoc; pageId: PageId } {
  const { connection, connectionName, resource, kind, described, tools } = opts;
  const fresh = opts.freshIds === true;
  const id = {
    app: (): AppId => (fresh ? newStudioId("app") : (`app_auto${resource.replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "rec"}0001` as AppId)),
    page: (k: string): PageId => (fresh ? newStudioId("page") : (`pg_auto${k.replace(/[^A-Za-z0-9]/g, "").slice(0, 16)}1` as PageId)),
    cmp: (k: string): ComponentId => (fresh ? newStudioId("component") : (`cmp_auto${k.replace(/[^A-Za-z0-9]/g, "").slice(0, 16)}1` as ComponentId)),
    qry: (k: string): QueryId => (fresh ? newStudioId("query") : (`qry_auto${k.replace(/[^A-Za-z0-9]/g, "").slice(0, 16)}1` as QueryId)),
  };

  const hasRecordsQuery = tools.some((t) => t.name === "records_query");
  const hasRecordsGet = tools.some((t) => t.name === "records_get");
  const hasHistory = tools.some((t) => t.name === "record_versions");
  const hasComments = tools.some((t) => t.name === "record_comments");
  const hasAddComment = tools.some((t) => t.name === "record_comment_add");
  const singular = singularize(resource);
  const label = described?.label ?? humanize(resource);
  const singularLabel = humanize(singular);

  const pageId = id.page(`${resource}${kind}`);
  const components: Record<ComponentId, StudioComponent> = {};
  const queries: Record<QueryId, StudioQuery> = {};
  const topComponents: ComponentId[] = [];

  const refsMap = new Map<string, { resource: string; labelField?: string }>();
  for (const col of described?.columns ?? []) {
    if (col.references) refsMap.set(col.name, col.references);
  }

  // Matching write tools for this resource
  const matchingTools = tools.filter(
    (t) =>
      t.name.startsWith(`${resource}_`) ||
      t.name.startsWith(`${singular}_`) ||
      described?.actions.includes(t.name),
  );
  const createTool = matchingTools.find((t) => t.name === `${resource}_create` || t.name === `${singular}_create` || t.name === `create_${singular}`);
  const plainListTool = matchingTools.find(
    (t) =>
      t.annotations?.readOnlyHint === true &&
      (t.name.includes("search") || t.name.includes("list") || t.name.includes("query")),
  );

  if (kind === "list") {
    const listQueryId = id.qry(`${resource}List`);
    const filtersCmpId = id.cmp(`${resource}Filters`);
    const tableCmpId = id.cmp(`${resource}Table`);

    const enumFilters: StudioFilterInput[] = [];
    const queryFilters: StudioQueryFilter[] = [];
    for (const [field, values] of Object.entries(described?.enums ?? {})) {
      if (enumFilters.length >= 4 || values.length === 0) continue;
      enumFilters.push({
        id: deterministicItemId("flt", `auto:${resource}:flt:${field}`),
        key: field,
        label: humanize(field),
        input: "select",
        options: values.map((v) => ({ label: humanize(v), value: v })),
      });
      queryFilters.push({
        id: deterministicItemId("flt", `auto:${resource}:qflt:${field}`),
        field,
        op: "eq",
        value: { input: filtersCmpId, key: field },
      });
    }

    if (enumFilters.length > 0) {
      components[filtersCmpId] = { type: "filters", fields: enumFilters };
      topComponents.push(filtersCmpId);
    }

    if (hasRecordsQuery && described) {
      queries[listQueryId] = {
        kind: "list",
        pageId,
        connection,
        resource,
        ...(queryFilters.length ? { filters: queryFilters } : {}),
        ...(described.includes.length ? { includes: described.includes.map((i) => i.name).slice(0, 4) } : {}),
        pageSize: 25,
      };
    } else if (plainListTool) {
      const props = (plainListTool.inputSchema?.properties ?? {}) as Record<string, unknown>;
      const toolArgs: Record<string, { input: ComponentId; key: string }> = {};
      for (const flt of enumFilters) {
        if (flt.key in props) toolArgs[flt.key] = { input: filtersCmpId, key: flt.key };
      }
      queries[listQueryId] = {
        kind: "tool",
        pageId,
        connection,
        tool: plainListTool.name,
        ...(Object.keys(toolArgs).length ? { args: toolArgs } : {}),
        paging: {
          mode: "page" in props ? "page" : "none",
          ...("page" in props ? { pageArg: "page" } : {}),
          ...("page_size" in props ? { pageSizeArg: "page_size" } : {}),
          pageSize: 25,
        },
        ...("query" in props ? { search: { arg: "query" } } : {}),
        ...("sort_by" in props ? { sort: { fieldArg: "sort_by", ...("sort_dir" in props ? { dirArg: "sort_dir" } : {}) } } : {}),
      };
    } else {
      throw new HelmError("not_found", `"${connectionName}" does not offer a list tool for "${resource}".`);
    }

    const colNames = described ? described.listColumns : ["id", "name", "status"];
    const columns: StudioColumn[] = colNames.map((colName, idx) => {
      const meta = described?.columns.find((c) => c.name === colName);
      return {
        id: deterministicItemId("col", `auto:${resource}:col:${colName}:${idx}`),
        label: humanize(colName),
        field: colName,
        format: meta ? formatForColumn(meta, described?.enums ?? {}) : "text",
        sortable: !colName.includes("."),
        ...(meta?.references
          ? { link: { kind: "record", connection, resource: meta.references.resource, id: { row: colName } } }
          : {}),
      };
    });

    components[tableCmpId] = {
      type: "table",
      title: label,
      query: listQueryId,
      columns,
      rowIdField: "id",
      rowLink: { kind: "record", connection, resource, id: { row: "id" } },
      emptyText: `No ${label.toLowerCase()} yet.`,
      errorText: `Could not load ${label.toLowerCase()}.`,
    };
    topComponents.push(tableCmpId);

    // Inline create form inside a dialog when a create tool is available
    if (createTool) {
      const formCmpId = id.cmp(`${resource}CreateForm`);
      const dialogCmpId = id.cmp(`${resource}CreateDialog`);
      const formFields = buildFormFieldsFromTool(createTool, connection, {
        knownResources: opts.knownResources,
        references: refsMap,
      });
      if (formFields.length > 0) {
        components[formCmpId] = {
          type: "form",
          title: `New ${singularLabel}`,
          connection,
          tool: createTool.name,
          fields: formFields,
          submitLabel: `Create ${singularLabel}`,
          after: { say: `${singularLabel} created.`, refresh: [listQueryId] },
        };
        components[dialogCmpId] = {
          type: "dialog",
          title: `New ${singularLabel}`,
          triggerLabel: `New ${singularLabel}`,
          triggerTone: "accent",
          children: [formCmpId],
        };
        topComponents.unshift(dialogCmpId);
      }
    }
  } else if (kind === "detail") {
    const getQueryId = id.qry(`${resource}Get`);
    const detailCmpId = id.cmp(`${resource}Detail`);

    if (hasRecordsGet && described) {
      queries[getQueryId] = {
        kind: "get",
        pageId,
        connection,
        resource,
        id: { param: "id" },
        ...(described.includes.length ? { includes: described.includes.map((i) => i.name).slice(0, 4) } : {}),
      };
    } else {
      const plainGet = matchingTools.find(
        (t) => t.annotations?.readOnlyHint === true && (t.name.includes("get") || t.name.includes("detail")),
      );
      if (!plainGet) {
        throw new HelmError("not_found", `"${connectionName}" does not offer a detail tool for "${resource}".`);
      }
      queries[getQueryId] = {
        kind: "tool",
        pageId,
        connection,
        tool: plainGet.name,
        args: { id: { param: "id" } },
      };
    }

    const isTechnicalCol = (name: string) =>
      /^(id|lat|lng|latitude|longitude|.*_id|.*_uuid|.*_key)$/i.test(name);
    const orderedCols = [...(described?.columns ?? [{ name: "id", type: "bigint" }])].sort((a, b) => {
      const ta = isTechnicalCol(a.name) ? 1 : 0;
      const tb = isTechnicalCol(b.name) ? 1 : 0;
      return ta - tb;
    });
    const detailFields: StudioDetailField[] = orderedCols.map((col, idx) => ({
      id: deterministicItemId("fld", `auto:${resource}:detail:${col.name}:${idx}`),
      label: /_(photo|image|avatar|pic|picture)_url$/i.test(col.name)
        ? humanize(col.name.replace(/_url$/i, ""))
        : humanize(col.name),
      field: col.name,
      format: formatForColumn(col, described?.enums ?? {}),
      ...(col.references
        ? { link: { kind: "record", connection, resource: col.references.resource, id: { row: col.name } } }
        : {}),
    }));

    // Member actions (single-record writes accepting `<singular>_id` or `id`, excluding create/batch)
    const memberActions: AppAction[] = [];
    for (const tool of matchingTools) {
      if (tool.annotations?.readOnlyHint === true) continue;
      if (tool === createTool || tool.name.includes("batch")) continue;
      const props = (tool.inputSchema?.properties ?? {}) as Record<string, unknown>;
      const idArg = `${singular}_id` in props ? `${singular}_id` : "id" in props ? "id" : null;
      if (!idArg) continue;
      const req = Array.isArray(tool.inputSchema?.required) ? (tool.inputSchema.required as string[]) : [];
      // Only attach one-click member actions whose only required param is the record id; complex forms can be opened as form pages
      const otherRequired = req.filter((r) => r !== idArg && r !== "idempotency_key" && r !== "idempotencyKey");
      if (otherRequired.length > 0) continue;
      const shortLabel = humanize(tool.name.replace(new RegExp(`^(${resource}|${singular})_`), ""));
      const ui = toolUiMeta(tool);
      memberActions.push({
        id: deterministicItemId("btn", `auto:${resource}:act:${tool.name}`),
        label: shortLabel.slice(0, 60),
        connection,
        tool: tool.name,
        input: { [idArg]: { param: "id" } },
        confirm: {
          title: ui.confirm ?? `${shortLabel}?`,
          ...(ui.undoable ? { skipIfUndoable: true } : {}),
        },
        after: { refresh: [getQueryId] },
        tone: tool.annotations?.destructiveHint === true ? "danger" : "neutral",
      });
      if (memberActions.length >= STUDIO_LIMITS.maxDetailActions) break;
    }

    const titleField =
      described?.columns.find((c) => ["name", "title", "order_number", "email"].includes(c.name))?.name ??
      described?.columns[0]?.name ??
      "id";

    components[detailCmpId] = {
      type: "detail",
      query: getQueryId,
      titleField,
      fields: detailFields.slice(0, STUDIO_LIMITS.maxColumns),
      ...(memberActions.length ? { actions: memberActions } : {}),
      emptyText: `${singularLabel} not found.`,
      errorText: `Could not load this ${singularLabel.toLowerCase()}.`,
    };
    topComponents.push(detailCmpId);

    // Reverse relation child tables + History + Comments in a clean Tabs part (staying within 6-call budget!)
    const tabs: RecordTab[] = [];
    const maxChildTables = Math.min(3, STUDIO_LIMITS.pageCallBudget - 1);
    for (const rel of (described?.reverseRelations ?? []).slice(0, maxChildTables)) {
      if (!hasRecordsQuery) break;
      const childQryId = id.qry(`${resource}Rel${rel.name}`);
      const childTblId = id.cmp(`${resource}RelTbl${rel.name}`);
      queries[childQryId] = {
        kind: "list",
        pageId,
        connection,
        resource: rel.resource,
        filters: [
          {
            id: deterministicItemId("flt", `auto:${resource}:rel:${rel.name}:${rel.foreignKey}`),
            field: rel.foreignKey,
            op: "eq",
            value: { param: "id" },
          },
        ],
        pageSize: 15,
      };
      components[childTblId] = {
        type: "table",
        title: rel.label ?? humanize(rel.name),
        query: childQryId,
        columns: [
          { id: deterministicItemId("col", `auto:rel:${rel.name}:id`), label: "ID", field: "id", format: "mono" },
          { id: deterministicItemId("col", `auto:rel:${rel.name}:status`), label: "Status", field: "status", format: "badge" },
        ],
        rowIdField: "id",
        rowLink: { kind: "record", connection, resource: rel.resource, id: { row: "id" } },
        emptyText: `No ${(rel.label ?? rel.name).toLowerCase()} yet.`,
      };
      tabs.push({
        id: deterministicItemId("tab", `auto:${resource}:tab:${rel.name}`),
        label: rel.label ?? humanize(rel.name),
        children: [childTblId],
      });
    }

    if (hasHistory) {
      const histId = id.cmp(`${resource}History`);
      components[histId] = {
        type: "recordHistory",
        label: "History",
        connection,
        resource,
        query: getQueryId,
        recordId: { param: "id" },
        emptyText: "No history recorded yet.",
      };
      tabs.push({
        id: deterministicItemId("tab", `auto:${resource}:tab:history`),
        label: "History",
        children: [histId],
      });
    }

    if (hasComments) {
      const cmtId = id.cmp(`${resource}Comments`);
      components[cmtId] = {
        type: "recordComments",
        label: "Comments",
        connection,
        resource,
        query: getQueryId,
        recordId: { param: "id" },
        allowAdd: hasAddComment,
        emptyText: "No comments yet.",
      };
      tabs.push({
        id: deterministicItemId("tab", `auto:${resource}:tab:comments`),
        label: "Comments",
        children: [cmtId],
      });
    }

    if (tabs.length > 0) {
      const tabsCmpId = id.cmp(`${resource}Tabs`);
      components[tabsCmpId] = {
        type: "tabs",
        label: `${singularLabel} details`,
        tabs,
      };
      topComponents.push(tabsCmpId);
    }
  } else {
    // kind === "form"
    const formTool =
      createTool ??
      matchingTools.find((t) => t.annotations?.readOnlyHint !== true) ??
      tools.find((t) => t.annotations?.readOnlyHint !== true && t.name.includes(singular));
    if (!formTool) {
      throw new HelmError("not_found", `"${connectionName}" does not offer a form action for "${resource}".`);
    }
    const formCmpId = id.cmp(`${resource}Form`);
    const fields = buildFormFieldsFromTool(formTool, connection, {
      knownResources: opts.knownResources,
      references: refsMap,
    });
    components[formCmpId] = {
      type: "form",
      title: humanize(formTool.name),
      ...(formTool.description ? { description: formTool.description.slice(0, 400) } : {}),
      connection,
      tool: formTool.name,
      fields,
      submitLabel: formTool === createTool ? `Create ${singularLabel}` : "Save",
      after: { say: `${singularLabel} saved.`, refresh: true },
    };
    topComponents.push(formCmpId);
  }

  const pageName =
    kind === "list" ? label : kind === "detail" ? `${singularLabel} details` : `New ${singularLabel}`;

  const doc = canonicalAppDoc(
    AppDocSchema.parse({
      schemaVersion: APP_SCHEMA_VERSION,
      id: id.app(),
      name: pageName,
      revision: 0,
      connections: {
        [connection]: {
          name: connectionName,
          template: connection,
          why: `Reads and updates ${label.toLowerCase()} in ${connectionName}.`,
        },
      },
      homePageId: pageId,
      pages: {
        [pageId]: {
          name: pageName,
          ...(kind === "detail" ? { params: { id: { type: "id", required: true } } } : {}),
          components: topComponents,
          emptyText: `Nothing to show here yet.`,
          errorText: `Could not load this page.`,
        },
      },
      components,
      queries,
    }),
  );

  return { doc, pageId };
}

/** Discover `tools/list` and optional `schema_describe` for `(connection, resource)`. */
async function introspectResource(
  connection: string,
  resource: string,
  deps: SourcesRuntimeDeps,
  signal?: AbortSignal,
  deadline?: number,
): Promise<{ connectionName: string; tools: McpToolInfo[]; described: DescribedResource | null; knownResources: string[] }> {
  const cfg = deps.mcp.get(connection);
  if (!cfg || !cfg.enabled) {
    throw new HelmError("not_found", `Connection "${connection}" is not connected.`);
  }
  const connectionName = cfg.name || cfg.id;
  const remaining = () => (deadline !== undefined ? Math.max(1, deadline - Date.now()) : 15_000);
  let tools: McpToolInfo[];
  try {
    tools = await deps.mcp.discoverTools(connection, {
      timeoutMs: remaining(),
      ...(signal ? { signal } : {}),
    });
    deps.schemaWatch.observeTools(connection, tools);
  } catch (e) {
    const classified = classifyMcpFailure(connectionName, e);
    throw new HelmError(classified.kind === "not_signed_in" ? "unauthorized" : "unavailable", classified.message);
  }

  let described: DescribedResource | null = null;
  let knownResources: string[] = [];

  if (tools.some((t) => t.name === STUDIO_METADATA_TOOL)) {
    try {
      const callTimeout = Math.min(10_000, remaining());
      const [listRes, descRes] = await Promise.all([
        callAppMcpTool(
          {
            target: { kind: "direct", connectionId: connection },
            tool: STUDIO_METADATA_TOOL,
            args: {},
            mode: "read",
            tools,
            timeoutMs: callTimeout,
            ...(signal ? { signal } : {}),
          },
          { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
        ),
        callAppMcpTool(
          {
            target: { kind: "direct", connectionId: connection },
            tool: STUDIO_METADATA_TOOL,
            args: { resource },
            mode: "read",
            tools,
            timeoutMs: callTimeout,
            ...(signal ? { signal } : {}),
          },
          { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
        ),
      ]);
      if (!listRes.isError) {
        const listVal = decodeMcpResult(listRes) as Record<string, unknown> | unknown[];
        const arr = Array.isArray(listVal)
          ? listVal
          : Array.isArray((listVal as Record<string, unknown>)?.resources)
            ? ((listVal as Record<string, unknown>).resources as unknown[])
            : Array.isArray((listVal as Record<string, unknown>)?.rows)
              ? ((listVal as Record<string, unknown>).rows as unknown[])
              : [];
        knownResources = arr.flatMap((item) => {
          if (typeof item === "string") return [item];
          if (item && typeof item === "object" && typeof (item as Record<string, unknown>).resource === "string") {
            return [String((item as Record<string, unknown>).resource)];
          }
          return [];
        });
      }
      if (!descRes.isError) {
        described = parseDescribedResource(decodeMcpResult(descRes), resource);
      }
    } catch {
      // Fall back to plain tools/list introspection if schema_describe fails.
    }
  }

  return { connectionName, tools, described, knownResources };
}

/** Generate and execute a free `auto:` record page on opening (never persisted). */
export async function runAutoPage(
  input: AppsAutoPageInput,
  deps: SourcesRuntimeDeps,
  signal?: AbortSignal,
): Promise<AppsAutoPageResult> {
  const pageTimeoutMs = deps.pageTimeoutMs ?? 30_000;
  const deadline = Date.now() + pageTimeoutMs;
  const { connectionName, tools, described, knownResources } = await introspectResource(
    input.connection,
    input.resource,
    deps,
    signal,
    deadline,
  );
  const { doc, pageId } = buildAutoPageDoc({
    connection: input.connection,
    connectionName,
    resource: input.resource,
    kind: input.kind,
    described,
    tools,
    knownResources,
    freshIds: false,
  });

  const params: Record<string, string | number | boolean> = {};
  if (input.kind === "detail" && input.recordId !== undefined) {
    params.id = /^\d+$/.test(input.recordId) ? Number(input.recordId) : input.recordId;
  }
  for (const [k, v] of Object.entries(input.params ?? {})) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      params[k] = v;
    }
  }

  const paging: Record<string, { page: number }> = {};
  if (input.page !== undefined) {
    for (const [qid, q] of Object.entries(doc.queries)) {
      if (q.pageId === pageId && (q.kind === "list" || q.kind === "tool")) {
        paging[qid] = { page: input.page };
      }
    }
  }

  // Bind the explicitly requested connection slot so auto-pages run immediately for this server.
  const pageResult = await runAppPage(
    doc,
    { [input.connection]: input.connection },
    {
      appId: doc.id,
      pageId,
      params,
      fresh: true,
      ...(input.filters ? { filters: input.filters } : {}),
      ...(Object.keys(paging).length ? { paging } : {}),
    },
    { ...deps, pageTimeoutMs: Math.max(1, deadline - Date.now()) },
    { signal, skipOutputDriftCheck: !described },
  );

  return {
    doc,
    pageId,
    sources: pageResult.sources,
    connections: pageResult.connections,
  };
}

/**
 * Promote a free `auto:` record page into an owned, editable page saved inside an app.
 */
export async function promoteAutoPageIntoApp(
  input: { appId: AppId; connection: string; resource: string; kind: "list" | "detail" | "form" },
  deps: SourcesRuntimeDeps,
): Promise<{ summary: AppSummary; doc: AppDoc; pageId: PageId }> {
  const existingApp = deps.core.apps.require(input.appId);
  const currentDoc = deps.core.apps.getDoc(input.appId);
  if (!currentDoc) throw new HelmError("not_found", `App ${input.appId} has no readable version.`);

  const { connectionName, tools, described, knownResources } = await introspectResource(input.connection, input.resource, deps);
  const { doc: autoDoc, pageId } = buildAutoPageDoc({
    connection: input.connection,
    connectionName,
    resource: input.resource,
    kind: input.kind,
    described,
    tools,
    knownResources,
    freshIds: true,
  });

  const merged: AppDoc = canonicalAppDoc({
    ...currentDoc,
    revision: currentDoc.revision + 1,
    connections: {
      ...(autoDoc.connections ?? {}),
      ...(currentDoc.connections ?? {}),
    },
    pages: {
      ...currentDoc.pages,
      [pageId]: autoDoc.pages[pageId]!,
    },
    components: {
      ...currentDoc.components,
      ...autoDoc.components,
    },
    queries: {
      ...currentDoc.queries,
      ...autoDoc.queries,
    },
  });

  const saved = deps.core.apps.commitVersion({
    appId: existingApp.id,
    doc: merged,
    by: "me",
    words: `Customized the ${humanize(input.resource)} ${input.kind} page`,
  });

  return {
    summary: toAppSummary(saved.app, saved.doc),
    doc: saved.doc,
    pageId,
  };
}

// ---------------------------------------------------------------------------
// Record history & comments helpers
// ---------------------------------------------------------------------------

export async function fetchRecordHistory(
  input: { appId?: AppId; connection: string; resource: string; recordId: string; limit?: number },
  deps: Pick<SourcesRuntimeDeps, "mcp" | "schemaWatch"> & Partial<Pick<SourcesRuntimeDeps, "core" | "mcpOAuth">>,
  signal?: AbortSignal,
): Promise<{ items: { id: string; at: string; by: string; summary: string; details?: Record<string, unknown> }[] }> {
  let target: AppMcpTarget = { kind: "direct", connectionId: input.connection };
  if (input.appId && deps.core) {
    const app = deps.core.apps.get(input.appId);
    const doc = app ? deps.core.apps.getDoc(input.appId) : undefined;
    if (!app || !doc) throw new HelmError("not_found", `App ${input.appId} was not found.`);
    target = { kind: "app", doc, slotBindings: app.slotBindings, slot: input.connection };
  }
  const cfg = target.kind === "direct" ? deps.mcp.get(input.connection) : undefined;
  if (target.kind === "direct" && (!cfg || !cfg.enabled)) return { items: [] };

  const idVal = /^\d+$/.test(input.recordId) ? Number(input.recordId) : input.recordId;
  let res;
  try {
    res = await callAppMcpTool(
      {
        target,
        tool: "record_versions",
        args: { resource: input.resource, id: idVal, ...(input.limit ? { limit: input.limit } : {}) },
        mode: "read",
        timeoutMs: 15_000,
        ...(signal ? { signal } : {}),
      },
      { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
    );
  } catch (e) {
    if (e instanceof AppMcpDoorError) {
      if (e.code === "tool_missing" || e.code === "not_read_only" || e.code === "missing") {
        return { items: [] };
      }
      if (e.code === "needs_signin") throw new HelmError("unauthorized", e.message);
      throw new HelmError("forbidden", e.message);
    }
    const err = classifyMcpFailure(cfg?.name || input.connection, e);
    throw new HelmError(err.kind === "not_signed_in" ? "unauthorized" : "unavailable", err.message);
  }
  const decoded = decodeMcpResult(res);
  if (res.isError) {
    const structured = extractStructuredError(decoded);
    const err = classifyMcpFailure(cfg?.name || input.connection, structured.message ?? "Could not load history", { structured });
    throw new HelmError(err.kind === "not_allowed" ? "forbidden" : "unavailable", err.message);
  }
  const rawList = Array.isArray(decoded)
    ? decoded
    : Array.isArray((decoded as Record<string, unknown>)?.items)
      ? ((decoded as Record<string, unknown>).items as unknown[])
      : Array.isArray((decoded as Record<string, unknown>)?.versions)
        ? ((decoded as Record<string, unknown>).versions as unknown[])
        : [];
  const items = rawList
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
    .map((r, i) => ({
      id: String(r.id ?? `hist_${i}`),
      at: String(r.at ?? r.created_at ?? new Date().toISOString()),
      by: String(r.by ?? r.actor ?? r.whodunnit ?? "System"),
      summary: String(r.summary ?? r.event ?? "Updated"),
      ...(r.details && typeof r.details === "object" && !Array.isArray(r.details)
        ? { details: r.details as Record<string, unknown> }
        : {}),
    }));
  return { items };
}

export async function fetchRecordComments(
  input: { appId?: AppId; connection: string; resource: string; recordId: string; addText?: string },
  deps: Pick<SourcesRuntimeDeps, "mcp" | "schemaWatch"> & Partial<Pick<SourcesRuntimeDeps, "core" | "mcpOAuth">>,
  signal?: AbortSignal,
): Promise<{ items: { id: string; at: string; by: string; text: string }[] }> {
  // Adding a comment is a write and MUST go through `apps.action` (slot consent + confirmation + ledger),
  // never executed unconfirmed via `apps.recordComments`.
  if (input.addText !== undefined && input.addText.trim() !== "") {
    throw new HelmError(
      "forbidden",
      "Adding a comment requires confirmation through the app's action flow.",
    );
  }
  let target: AppMcpTarget = { kind: "direct", connectionId: input.connection };
  if (input.appId && deps.core) {
    const app = deps.core.apps.get(input.appId);
    const doc = app ? deps.core.apps.getDoc(input.appId) : undefined;
    if (!app || !doc) throw new HelmError("not_found", `App ${input.appId} was not found.`);
    target = { kind: "app", doc, slotBindings: app.slotBindings, slot: input.connection };
  }
  const cfg = target.kind === "direct" ? deps.mcp.get(input.connection) : undefined;
  if (target.kind === "direct" && (!cfg || !cfg.enabled)) return { items: [] };

  const idVal = /^\d+$/.test(input.recordId) ? Number(input.recordId) : input.recordId;
  let res;
  try {
    res = await callAppMcpTool(
      {
        target,
        tool: "record_comments",
        args: { resource: input.resource, id: idVal },
        mode: "read",
        timeoutMs: 15_000,
        ...(signal ? { signal } : {}),
      },
      { core: deps.core, mcp: deps.mcp, mcpOAuth: deps.mcpOAuth },
    );
  } catch (e) {
    if (e instanceof AppMcpDoorError) {
      if (e.code === "tool_missing" || e.code === "not_read_only" || e.code === "missing") {
        return { items: [] };
      }
      if (e.code === "needs_signin") throw new HelmError("unauthorized", e.message);
      throw new HelmError("forbidden", e.message);
    }
    const err = classifyMcpFailure(cfg?.name || input.connection, e);
    throw new HelmError(err.kind === "not_signed_in" ? "unauthorized" : "unavailable", err.message);
  }
  const decoded = decodeMcpResult(res);
  if (res.isError) {
    const structured = extractStructuredError(decoded);
    const err = classifyMcpFailure(cfg?.name || input.connection, structured.message ?? "Could not load comments", { structured });
    throw new HelmError(err.kind === "not_allowed" ? "forbidden" : "bad_request", err.message);
  }
  const rawList = Array.isArray(decoded)
    ? decoded
    : Array.isArray((decoded as Record<string, unknown>)?.items)
      ? ((decoded as Record<string, unknown>).items as unknown[])
      : Array.isArray((decoded as Record<string, unknown>)?.comments)
        ? ((decoded as Record<string, unknown>).comments as unknown[])
        : [];
  const items = rawList
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === "object"))
    .map((r, i) => ({
      id: String(r.id ?? `cmt_${i}`),
      at: String(r.at ?? r.created_at ?? new Date().toISOString()),
      by: String(r.by ?? r.author ?? "Unknown"),
      text: String(r.text ?? r.body ?? ""),
    }));
  return { items };
}
