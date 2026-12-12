import { z } from "zod";
import { Timestamp } from "./common";
import { ulid } from "./ids";

/**
 * Helm Studio Apps: one versioned, declarative JSON document per App.
 *
 * The runtime interprets the document; it never loads user code. Every page,
 * component and query has a random, stable id (never derived from a name), so
 * renames keep links and bindings intact. The document holds no credentials,
 * no rows and no free-form code: every object is strict (unknown keys are
 * rejected) and constants are bounded scalars.
 *
 * Reads go through a fixed, generic tool set (`records_query`, `records_get`,
 * `records_aggregate`) on a registered MCP connection, with a fixed number of
 * batched calls per page known at edit time. Writes are one confirmed batch
 * action per table that sends selected row ids in a single call.
 */

export const APP_SCHEMA_VERSION = 1 as const;

/** Hard limits the schema and validator enforce. */
export const STUDIO_LIMITS = {
  maxPages: 50,
  maxComponentsPerPage: 40,
  /** MCP calls one page load may make: one per query on the page. */
  pageCallBudget: 6,
  maxPageSize: 100,
  maxSelection: 100,
  maxFilters: 20,
  maxFields: 100,
  maxNames: 10,
  maxColumns: 30,
  maxMetrics: 10,
  maxRowButtons: 3,
  maxFilterInputs: 10,
  maxConditions: 5,
  maxConstList: 100,
} as const;

/** The only read tools a page may call, by query kind. */
export const STUDIO_READ_TOOLS = {
  list: "records_query",
  lookup: "records_query",
  aggregate: "records_aggregate",
  get: "records_get",
} as const;
export type StudioReadTool = (typeof STUDIO_READ_TOOLS)[keyof typeof STUDIO_READ_TOOLS];

/** Metadata tool read during explicit field discovery (never returns rows). */
export const STUDIO_METADATA_TOOL = "schema_describe";

/** Tools a batch action may never call: the read set and the metadata tool. */
export const STUDIO_RESERVED_TOOLS: readonly string[] = [
  "records_query",
  "records_get",
  "records_aggregate",
  STUDIO_METADATA_TOOL,
];

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

export const STUDIO_ID_PREFIXES = { app: "app", page: "pg", component: "cmp", query: "qry" } as const;
export type StudioIdKind = keyof typeof STUDIO_ID_PREFIXES;

const idTail = z.string().regex(/^[A-Za-z0-9]{4,40}$/);
const studioId = <P extends string>(prefix: P) => z.templateLiteral([z.literal(`${prefix}_`), idTail]);

export const AppIdSchema = studioId("app");
export type AppId = z.infer<typeof AppIdSchema>;
export const PageIdSchema = studioId("pg");
export type PageId = z.infer<typeof PageIdSchema>;
export const ComponentIdSchema = studioId("cmp");
export type ComponentId = z.infer<typeof ComponentIdSchema>;
export const QueryIdSchema = studioId("qry");
export type QueryId = z.infer<typeof QueryIdSchema>;

/** New random Studio id, e.g. `newStudioId("page")` → `pg_01J…`. */
export function newStudioId<K extends StudioIdKind>(kind: K, now?: number): `${(typeof STUDIO_ID_PREFIXES)[K]}_${string}` {
  return `${STUDIO_ID_PREFIXES[kind]}_${ulid(now)}`;
}

// ---------------------------------------------------------------------------
// Names, paths and values
// ---------------------------------------------------------------------------

/** Page param names, filter input keys and action argument names. */
export const StudioNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "must be an identifier");
const SEGMENT = "[A-Za-z_][A-Za-z0-9_]{0,63}";
/** A record field: `col`, `include.col` or `json_col.key` (at most 3 segments). */
export const STUDIO_FIELD_PATH_REGEX = new RegExp(`^${SEGMENT}(\\.${SEGMENT}){0,2}$`);
export const StudioFieldPathSchema = z.string().regex(STUDIO_FIELD_PATH_REGEX, "invalid field path");
/** Aggregate metric: `count` or `sum|avg|min|max:<field path>`. Also its result key. */
export const STUDIO_METRIC_REGEX = new RegExp(`^(count|(sum|avg|min|max):${SEGMENT}(\\.${SEGMENT}){0,2})$`);
export const StudioMetricSchema = z.string().regex(STUDIO_METRIC_REGEX, "metric must be count or sum|avg|min|max:<field>");
/** Id of a registered MCP server (`McpServerConfig.id`). */
export const StudioConnectionIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "invalid connection id");
export const StudioResourceSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/, "invalid resource name");
export const StudioToolNameSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/, "invalid tool name");

export const StudioScalarSchema = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()]);
export type StudioScalar = z.infer<typeof StudioScalarSchema>;
const ScalarOrList = z.union([StudioScalarSchema, z.array(StudioScalarSchema).max(STUDIO_LIMITS.maxConstList)]);

const ConstValue = z.strictObject({ const: ScalarOrList });
/** A declared param of the current page. */
const ParamValue = z.strictObject({ param: StudioNameSchema });
/** The current value of a filter input (`filters` component on the same page). */
const InputValue = z.strictObject({ input: ComponentIdSchema, key: StudioNameSchema });
/** A field of the row (table) or record (detail) the link sits on. */
const RowValue = z.strictObject({ row: StudioFieldPathSchema });
/** The selected row ids of the action's table. */
const SelectionValue = z.strictObject({ selection: z.literal(true) });

/** Values a query argument may read. Never a row: data reaches a query only through a join. */
export const StudioQueryValueSchema = z.union([ConstValue, ParamValue, InputValue]);
export type StudioQueryValue = z.infer<typeof StudioQueryValueSchema>;
/** Values a link param may carry (record ids from the row, page params, constants). */
export const StudioLinkValueSchema = z.union([ConstValue, ParamValue, RowValue]);
export type StudioLinkValue = z.infer<typeof StudioLinkValueSchema>;
/** Values a batch action argument may carry. Exactly one argument holds the selection. */
export const StudioActionValueSchema = z.union([ConstValue, ParamValue, SelectionValue]);
export type StudioActionValue = z.infer<typeof StudioActionValueSchema>;

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export const StudioFilterOpSchema = z.enum(["eq", "neq", "in", "gt", "gte", "lt", "lte", "ilike", "is_null"]);
export type StudioFilterOp = z.infer<typeof StudioFilterOpSchema>;

/** Server-side filter. A filter whose value resolves empty (unset input/param, "", []) is omitted. */
export const StudioQueryFilterSchema = z.strictObject({
  field: StudioFieldPathSchema,
  op: StudioFilterOpSchema,
  value: StudioQueryValueSchema,
});
export type StudioQueryFilter = z.infer<typeof StudioQueryFilterSchema>;

export const StudioSortSchema = z.strictObject({ field: StudioFieldPathSchema, dir: z.enum(["asc", "desc"]) });
export type StudioSort = z.infer<typeof StudioSortSchema>;

/**
 * Dependent query input: the distinct, non-null `parentField` values of the
 * parent's current rows become one `{ field, op: "in" }` filter. Rows join back
 * to parent rows where `row[field] == parentRow[parentField]`. The query is
 * skipped when the parent has no such values. Never one call per row.
 */
export const StudioJoinSchema = z.strictObject({
  parent: QueryIdSchema,
  parentField: StudioFieldPathSchema,
  field: StudioFieldPathSchema,
});
export type StudioJoin = z.infer<typeof StudioJoinSchema>;

const names = z.array(StudioNameSchema).max(STUDIO_LIMITS.maxNames);
const filters = z.array(StudioQueryFilterSchema).max(STUDIO_LIMITS.maxFilters);
const fields = z.array(StudioFieldPathSchema).min(1).max(STUDIO_LIMITS.maxFields);
const queryBase = {
  pageId: PageIdSchema,
  connection: StudioConnectionIdSchema,
  resource: StudioResourceSchema,
};

/** One-based paged list (`records_query`). The table bound to it owns page and sort state. */
export const StudioListQuerySchema = z.strictObject({
  kind: z.literal("list"),
  ...queryBase,
  scopes: names.optional(),
  filters: filters.optional(),
  /** Omit for the server's default list columns. */
  fields: fields.optional(),
  includes: names.optional(),
  /** Default sort; a sortable table column may override it. Own columns only. */
  sort: StudioSortSchema.optional(),
  pageSize: z.number().int().min(1).max(STUDIO_LIMITS.maxPageSize).optional(),
});
/** Names, contacts or other per-key details for the parent's visible rows (`records_query`, page 1). */
export const StudioLookupQuerySchema = z.strictObject({
  kind: z.literal("lookup"),
  ...queryBase,
  via: StudioJoinSchema,
  scopes: names.optional(),
  filters: filters.optional(),
  fields: fields.optional(),
  includes: names.optional(),
});
/** One grouped aggregate over the parent's visible ids (`records_aggregate`, grouped by `via.field`). */
export const StudioAggregateQuerySchema = z.strictObject({
  kind: z.literal("aggregate"),
  ...queryBase,
  via: StudioJoinSchema,
  scopes: names.optional(),
  filters: filters.optional(),
  metrics: z.array(StudioMetricSchema).min(1).max(STUDIO_LIMITS.maxMetrics),
});
/** One record by id (`records_get`), e.g. the page's subject from a page param. */
export const StudioGetQuerySchema = z.strictObject({
  kind: z.literal("get"),
  ...queryBase,
  id: z.union([ConstValue, ParamValue]),
  includes: names.optional(),
});

export const StudioQuerySchema = z.discriminatedUnion("kind", [
  StudioListQuerySchema,
  StudioLookupQuerySchema,
  StudioAggregateQuerySchema,
  StudioGetQuerySchema,
]);
export type StudioQuery = z.infer<typeof StudioQuerySchema>;
export type StudioListQuery = z.infer<typeof StudioListQuerySchema>;
export type StudioLookupQuery = z.infer<typeof StudioLookupQuerySchema>;
export type StudioAggregateQuery = z.infer<typeof StudioAggregateQuerySchema>;
export type StudioGetQuery = z.infer<typeof StudioGetQuerySchema>;
export type StudioQueryKind = StudioQuery["kind"];

/** Filters of a query (`get` has none). */
export const studioQueryFilters = (q: StudioQuery): StudioQueryFilter[] => (q.kind === "get" ? [] : (q.filters ?? []));

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

const linkParams = z.record(StudioNameSchema, StudioLinkValueSchema);

/**
 * Where a click goes. Apps, pages and Sites are addressed by id only. Free URLs
 * are limited to `mailto:` / `tel:` built from the non-empty value of the cell
 * or detail field the link sits on.
 */
export const StudioLinkSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("page"), pageId: PageIdSchema, params: linkParams.optional() }),
  /** Another App; `pageId` defaults to its Home. Unknown targets render disabled with a reason. */
  z.strictObject({ kind: z.literal("app"), appId: AppIdSchema, pageId: PageIdSchema.optional(), params: linkParams.optional() }),
  /** A Site (Web App) by id. */
  z.strictObject({ kind: z.literal("site"), siteId: z.string().min(1).max(64) }),
  z.strictObject({ kind: z.literal("mailto") }),
  z.strictObject({ kind: z.literal("tel") }),
]);
export type StudioLink = z.infer<typeof StudioLinkSchema>;

// ---------------------------------------------------------------------------
// Components
// ---------------------------------------------------------------------------

export const StudioFormatSchema = z.enum(["text", "number", "date", "datetime", "badge", "mono"]);
export type StudioFormat = z.infer<typeof StudioFormatSchema>;

const label = z.string().trim().min(1).max(80);

/** A table cell. `from` reads a lookup/aggregate joined to the table's list query. */
export const StudioColumnSchema = z.strictObject({
  label,
  /** Field path, or for an aggregate source the metric key (e.g. `count`). */
  field: z.union([StudioFieldPathSchema, StudioMetricSchema]),
  from: QueryIdSchema.optional(),
  format: StudioFormatSchema.optional(),
  /** Offer this column as a sort key (own, non-dotted fields only). */
  sortable: z.boolean().optional(),
  link: StudioLinkSchema.optional(),
});
export type StudioColumn = z.infer<typeof StudioColumnSchema>;

export const StudioRowConditionSchema = z.strictObject({
  field: StudioFieldPathSchema,
  op: z.enum(["eq", "neq", "in", "not_in", "is_null", "not_null"]),
  value: ScalarOrList.optional(),
});
export type StudioRowCondition = z.infer<typeof StudioRowConditionSchema>;

/**
 * Time window relative to a field of the action's `record`, in minutes.
 * Open when `now >= t + fromMinutes` (if set) and `now <= t + toMinutes` (if set).
 * Example: `{ field: "starts_at", fromMinutes: -30 }` opens 30 minutes before start.
 */
export const StudioTimeWindowSchema = z.strictObject({
  field: StudioFieldPathSchema,
  fromMinutes: z.number().int().min(-525_600).max(525_600).optional(),
  toMinutes: z.number().int().min(-525_600).max(525_600).optional(),
});
export type StudioTimeWindow = z.infer<typeof StudioTimeWindowSchema>;

/**
 * One confirmed write over the selected rows, sent as a single call (never
 * chunked, never per row). Runs only from the published App in Live mode.
 */
export const StudioBatchActionSchema = z.strictObject({
  label: z.string().trim().min(1).max(60),
  connection: StudioConnectionIdSchema,
  tool: StudioToolNameSchema,
  /** Tool arguments; exactly one holds `{ selection: true }`. */
  input: z.record(StudioNameSchema, StudioActionValueSchema),
  /** Upper bound on selected rows (default and maximum 100). */
  maxSelected: z.number().int().min(1).max(STUDIO_LIMITS.maxSelection).optional(),
  /** A `get` query on the page: the subject the window and confirm text read. */
  record: QueryIdSchema.optional(),
  window: StudioTimeWindowSchema.optional(),
  /** Text may use `{count}` and `{record.<field>}`. */
  confirm: z.strictObject({
    title: z.string().trim().min(1).max(120),
    message: z.string().max(500).optional(),
    confirmLabel: z.string().trim().min(1).max(40).optional(),
  }),
  tone: z.enum(["neutral", "accent", "danger"]).optional(),
});
export type StudioBatchAction = z.infer<typeof StudioBatchActionSchema>;

export const StudioFilterInputSchema = z.strictObject({
  key: StudioNameSchema,
  label,
  input: z.enum(["text", "number", "date", "select"]),
  options: z
    .array(z.strictObject({ label, value: z.union([z.string().max(200), z.number().finite()]) }))
    .max(100)
    .optional(),
});
export type StudioFilterInput = z.infer<typeof StudioFilterInputSchema>;

export const StudioTextComponentSchema = z.strictObject({ type: z.literal("text"), text: z.string().max(4000) });
export const StudioLinkComponentSchema = z.strictObject({ type: z.literal("link"), label, link: StudioLinkSchema });
export const StudioFiltersComponentSchema = z.strictObject({
  type: z.literal("filters"),
  fields: z.array(StudioFilterInputSchema).max(STUDIO_LIMITS.maxFilterInputs),
});
export const StudioDetailComponentSchema = z.strictObject({
  type: z.literal("detail"),
  /** A `get` query on the same page. */
  query: QueryIdSchema.optional(),
  titleField: StudioFieldPathSchema.optional(),
  fields: z
    .array(z.strictObject({ label, field: StudioFieldPathSchema, format: StudioFormatSchema.optional(), link: StudioLinkSchema.optional() }))
    .max(STUDIO_LIMITS.maxColumns),
});
export const StudioTableComponentSchema = z.strictObject({
  type: z.literal("table"),
  title: z.string().trim().max(120).optional(),
  /** A `list` query on the same page; at most one table per list query. */
  query: QueryIdSchema.optional(),
  columns: z.array(StudioColumnSchema).max(STUDIO_LIMITS.maxColumns),
  /** Row id field used for selection and links (default `id`). */
  rowIdField: StudioFieldPathSchema.optional(),
  /** Drill-down: clicking a row follows this link. */
  rowLink: StudioLinkSchema.optional(),
  /** Explicit per-row buttons (e.g. "Open roll call"). */
  rowButtons: z.array(z.strictObject({ label: z.string().trim().min(1).max(40), link: StudioLinkSchema })).max(STUDIO_LIMITS.maxRowButtons).optional(),
  /** Rows are selectable when present; a row is eligible when every condition holds. */
  selection: z.strictObject({ when: z.array(StudioRowConditionSchema).max(STUDIO_LIMITS.maxConditions).optional() }).optional(),
  batchAction: StudioBatchActionSchema.optional(),
  emptyText: z.string().max(200).optional(),
});

export const StudioComponentSchema = z.discriminatedUnion("type", [
  StudioTextComponentSchema,
  StudioLinkComponentSchema,
  StudioFiltersComponentSchema,
  StudioDetailComponentSchema,
  StudioTableComponentSchema,
]);
export type StudioComponent = z.infer<typeof StudioComponentSchema>;
export type StudioComponentType = StudioComponent["type"];
export type StudioTextComponent = z.infer<typeof StudioTextComponentSchema>;
export type StudioLinkComponent = z.infer<typeof StudioLinkComponentSchema>;
export type StudioFiltersComponent = z.infer<typeof StudioFiltersComponentSchema>;
export type StudioDetailComponent = z.infer<typeof StudioDetailComponentSchema>;
export type StudioTableComponent = z.infer<typeof StudioTableComponentSchema>;

// ---------------------------------------------------------------------------
// Pages and the App document
// ---------------------------------------------------------------------------

/** `id` accepts a non-empty string or an integer (record ids). Params are required unless `required: false`. */
export const StudioPageParamSchema = z.strictObject({
  type: z.enum(["string", "number", "id"]),
  required: z.boolean().optional(),
});
export type StudioPageParam = z.infer<typeof StudioPageParamSchema>;

export const StudioPageSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  params: z.record(StudioNameSchema, StudioPageParamSchema).optional(),
  /** Ordered component ids. */
  components: z.array(ComponentIdSchema).max(STUDIO_LIMITS.maxComponentsPerPage),
  /** Page an explicit Back control returns to (navigation state restores filters, page and row). */
  returnTo: PageIdSchema.optional(),
});
export type StudioPage = z.infer<typeof StudioPageSchema>;

export const AppDocSchema = z.strictObject({
  schemaVersion: z.literal(APP_SCHEMA_VERSION),
  id: AppIdSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().max(500).optional(),
  /** Draft revision; increments by one per accepted save. A published copy keeps the revision it came from. */
  revision: z.number().int().nonnegative(),
  homePageId: PageIdSchema,
  pages: z.record(PageIdSchema, StudioPageSchema),
  components: z.record(ComponentIdSchema, StudioComponentSchema),
  queries: z.record(QueryIdSchema, StudioQuerySchema),
});
export type AppDoc = z.infer<typeof AppDocSchema>;

/** A blank, valid draft: one empty Home page at revision 0. */
export function createBlankApp(input: { name: string; id?: AppId; homePageId?: PageId; description?: string }): AppDoc {
  const homePageId = input.homePageId ?? (newStudioId("page") as PageId);
  return {
    schemaVersion: APP_SCHEMA_VERSION,
    id: input.id ?? (newStudioId("app") as AppId),
    name: input.name.trim() || "Untitled App",
    ...(input.description ? { description: input.description } : {}),
    revision: 0,
    homePageId,
    pages: { [homePageId]: { name: "Home", components: [] } },
    components: {},
    queries: {},
  };
}

// ---------------------------------------------------------------------------
// Connection metadata (explicit discovery; never rows)
// ---------------------------------------------------------------------------

/** Mirrors a generic `schema_describe { resource }` reply. */
export const StudioResourceMetaSchema = z.object({
  resource: z.string().min(1),
  columns: z.array(z.object({ name: z.string().min(1), type: z.string().default("") })),
  enums: z.record(z.string(), z.array(z.string())).optional(),
  includes: z.array(z.object({ name: z.string().min(1), resource: z.string().min(1) })).default([]),
  scopes: z.array(z.string()).default([]),
  /** Computed fields `records_get` adds beyond the columns. */
  extraFields: z.array(z.string()).default([]),
});
export type StudioResourceMeta = z.output<typeof StudioResourceMetaSchema>;

/** One tool from the viewer's `tools/list`. */
export const StudioToolMetaSchema = z.object({
  name: z.string().min(1),
  /** Stable hash of the tool's input schema (drift detection). */
  inputSchemaHash: z.string().optional(),
  /** `maxItems` of top-level array arguments, e.g. `{ ids: 100 }`. */
  arrayMaxItems: z.record(z.string(), z.number().int().positive()).optional(),
  /** Advisory only; never treated as a safety guarantee. */
  readOnlyHint: z.boolean().optional(),
});
export type StudioToolMeta = z.output<typeof StudioToolMetaSchema>;

export const StudioConnectionMetadataSchema = z.object({
  connection: StudioConnectionIdSchema,
  fetchedAt: Timestamp,
  tools: z.array(StudioToolMetaSchema),
  resources: z.array(StudioResourceMetaSchema),
});
export type StudioConnectionMetadata = z.output<typeof StudioConnectionMetadataSchema>;

// ---------------------------------------------------------------------------
// Validation issues
// ---------------------------------------------------------------------------

/**
 * - `error`: structurally broken or unsafe (dangling ref, bad path, cycle, over budget). Save and publish reject it.
 * - `blocker`: fine in a draft, blocks publish (incomplete config, field/tool the connection does not list).
 * - `warning`: informative (disconnected page, unknown cross-app target, unused query).
 */
export const StudioIssueSeveritySchema = z.enum(["error", "blocker", "warning"]);
export type StudioIssueSeverity = z.infer<typeof StudioIssueSeveritySchema>;

export const StudioIssueSchema = z.object({
  severity: StudioIssueSeveritySchema,
  code: z.string().min(1),
  message: z.string(),
  /** Dotted location in the document, e.g. `components.cmp_x.columns.2.field`. */
  path: z.string(),
  pageId: PageIdSchema.optional(),
  componentId: ComponentIdSchema.optional(),
  queryId: QueryIdSchema.optional(),
});
export type StudioIssue = z.infer<typeof StudioIssueSchema>;
