import { z } from "zod";
import { hasBidiControls, isLocalOrPrivateHost } from "./text-safety";
import { canonicalJson, prettyCanonicalJson, sha256Hex } from "./canonical";
import { Timestamp } from "./common";
import { ulid } from "./ids";

/**
 * Helm Apps: the one declarative JSON document (`AppDoc`) for every App.
 *
 * Every page, part (`cmp_`), source (`qry_`), action (`act_`), definition (`def_`),
 * and inner list item (`itm_`/`col_`/`fld_`/`tab_`/`flt_`/`btn_`) carries a random,
 * stable id never derived from a name, so renames, reorders, and company updates
 * merge cleanly. The document never holds credentials, rows, or secrets.
 */

export const APP_SCHEMA_VERSION = 1 as const;

/** Hard limits the schema and validator enforce. */
export const STUDIO_LIMITS = {
  maxPages: 50,
  maxComponentsPerPage: 40,
  maxContainerDepth: 6,
  /** MCP calls one page load may make: one per query on the page. */
  pageCallBudget: 6,
  maxPageSize: 100,
  maxSelection: 100,
  maxFilters: 20,
  maxFields: 100,
  maxNames: 10,
  maxColumns: 30,
  maxMetrics: 10,
  maxRowButtons: 6,
  maxFilterInputs: 10,
  maxConditions: 5,
  maxConstList: 100,
  maxDefinitions: 50,
  maxDefinitionProps: 20,
  maxDefinitionParts: 24,
  maxPins: 100,
  maxPinStyles: 20,
  maxTabs: 20,
  maxColumnPanels: 6,
  maxFormFields: 40,
  maxActions: 40,
  maxDetailActions: 12,
  maxConnections: 20,
  maxCodeChars: 200_000,
} as const;

/** Fixed native lists supported on Stripe MCP connections without the records interface. */
export const STUDIO_STRIPE_LIST_TOOLS = [
  "list_customers", "list_invoices", "list_payment_intents", "list_subscriptions", "list_products", "list_prices",
] as const;

/** Generic read tools by records query kind. */
export const STUDIO_READ_TOOLS = {
  list: "records_query",
  lookup: "records_query",
  aggregate: "records_aggregate",
  get: "records_get",
} as const;
export type StudioReadTool = (typeof STUDIO_READ_TOOLS)[keyof typeof STUDIO_READ_TOOLS];

/** Metadata tool read during explicit field discovery (never returns rows). */
export const STUDIO_METADATA_TOOL = "schema_describe";

/** Tools a write action may never call: the records read set and the metadata tool. */
export const STUDIO_RESERVED_TOOLS: readonly string[] = [
  "records_query",
  "records_get",
  "records_aggregate",
  STUDIO_METADATA_TOOL,
  ...STUDIO_STRIPE_LIST_TOOLS,
];

// ---------------------------------------------------------------------------
// Ids
// ---------------------------------------------------------------------------

export const STUDIO_ID_PREFIXES = {
  app: "app",
  page: "pg",
  component: "cmp",
  query: "qry",
  definition: "def",
  action: "act",
  item: "itm",
} as const;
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
export const DefinitionIdSchema = studioId("def");
export type DefinitionId = z.infer<typeof DefinitionIdSchema>;
export const ActionIdSchema = studioId("act");
export type ActionId = z.infer<typeof ActionIdSchema>;

/** Stable id for inner list items (columns, detail fields, tabs, filters, row buttons, form fields). */
export const ItemIdSchema = z.string().regex(/^(itm|col|fld|tab|flt|btn)_[A-Za-z0-9]{4,40}$/, "invalid item id");
export type ItemId = z.infer<typeof ItemIdSchema>;

export const AppVersionIdSchema = z.string().regex(/^ver_[A-Za-z0-9_-]{4,80}$/, "invalid version id");
export type AppVersionId = z.infer<typeof AppVersionIdSchema>;

/** New random Studio/App id, e.g. `newStudioId("page")` -> `pg_01J...`. */
export function newStudioId<K extends StudioIdKind>(kind: K, now?: number): `${(typeof STUDIO_ID_PREFIXES)[K]}_${string}` {
  return `${STUDIO_ID_PREFIXES[kind]}_${ulid(now)}`;
}

/** Deterministic inner-list item id (stable across pods migrating identical legacy docs). */
export function deterministicItemId(prefix: "itm" | "col" | "fld" | "tab" | "flt" | "btn", key: string): ItemId {
  return `${prefix}_${sha256Hex(key).slice(0, 16)}` as ItemId;
}

// ---------------------------------------------------------------------------
// Names, paths, connections and values
// ---------------------------------------------------------------------------

/** Page param names, filter input keys, form field names and action argument names. */
export const StudioNameSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,63}$/, "must be an identifier");
const SEGMENT = "[A-Za-z_][A-Za-z0-9_]{0,63}";
/** A record field: `col`, `include.col` or `json_col.key` (at most 3 segments). */
export const STUDIO_FIELD_PATH_REGEX = new RegExp(`^${SEGMENT}(\\.${SEGMENT}){0,2}$`);
export const StudioFieldPathSchema = z.string().regex(STUDIO_FIELD_PATH_REGEX, "invalid field path");
/** Deeper path allowed when picking a nested result out of an arbitrary tool/script payload. */
export const AppResultPathSchema = z.string().regex(/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+){0,7}$/, "invalid result path");
/** Aggregate metric: `count` or `sum|avg|min|max:<field path>`. Also its result key. */
export const STUDIO_METRIC_REGEX = new RegExp(`^(count|(sum|avg|min|max):${SEGMENT}(\\.${SEGMENT}){0,2})$`);
export const StudioMetricSchema = z.string().regex(STUDIO_METRIC_REGEX, "metric must be count or sum|avg|min|max:<field>");
/** Connection slot id (also matches a registered MCP server id). */
export const StudioConnectionIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/, "invalid connection id");
export const StudioResourceSchema = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/, "invalid resource name");
export const StudioToolNameSchema = z.string().regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/, "invalid tool name");
export const HubAppIdSchema = z.string().regex(/^[a-z0-9][a-z0-9_-]{1,79}$/, "invalid hub app id");
export type HubAppId = z.infer<typeof HubAppIdSchema>;

/** What connection slot an app needs (never carries a credential or key). */
export const AppConnectionSlotSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  url: z.string().trim().min(1).max(2048).optional(),
  template: z.string().trim().min(1).max(120).optional(),
  why: z.string().trim().min(1).max(400),
});
export type AppConnectionSlot = z.infer<typeof AppConnectionSlotSchema>;

/** Known company release an app came from (stored alongside each version snapshot). */
export const AppOriginSchema = z.strictObject({
  hubAppId: HubAppIdSchema,
  release: z.number().int().nonnegative(),
  baseHash: z.string().min(1).max(128),
  /** Set when the person went back from company release R so automatic sync does not silently re-apply R or newer. */
  heldBackFromRelease: z.number().int().positive().optional(),
  /** Newer company release (> heldBackFromRelease) offered while the person stays on an older version. */
  offeredRelease: z.number().int().positive().optional(),
});
export type AppOrigin = z.infer<typeof AppOriginSchema>;

export const StudioScalarSchema = z.union([z.string().max(500), z.number().finite(), z.boolean(), z.null()]);
export type StudioScalar = z.infer<typeof StudioScalarSchema>;
const ScalarOrList = z.union([StudioScalarSchema, z.array(StudioScalarSchema).max(STUDIO_LIMITS.maxConstList)]);

const ConstValue = z.strictObject({ const: ScalarOrList });
/** A declared param of the current page. */
const ParamValue = z.strictObject({ param: StudioNameSchema });
/** A filter field or standalone control on the same page. */
const InputValue = z.strictObject({ input: ComponentIdSchema, key: StudioNameSchema });
/** A field of the row (table) or record (detail) the link or action sits on. */
const RowValue = z.strictObject({ row: StudioFieldPathSchema });
/** A field submitted in a form. */
const FormValue = z.strictObject({ form: StudioNameSchema });
/** The selected row ids of the action's table. */
const SelectionValue = z.strictObject({ selection: z.literal(true) });

/** Values a query/source argument may read. Never a row: data reaches a query only through a join. */
export const StudioQueryValueSchema = z.union([ConstValue, ParamValue, InputValue]);
export type StudioQueryValue = z.infer<typeof StudioQueryValueSchema>;
/** Values a link param may carry (record ids from the row, page params, constants). */
export const StudioLinkValueSchema = z.union([ConstValue, ParamValue, RowValue]);
export type StudioLinkValue = z.infer<typeof StudioLinkValueSchema>;
/** Values a batch action argument may carry. Exactly one argument holds the selection. */
export const StudioActionValueSchema = z.union([ConstValue, ParamValue, SelectionValue]);
export type StudioActionValue = z.infer<typeof StudioActionValueSchema>;
/** Values any general action (button, row, form, detail, declared code action) may carry. */
export const AppActionValueSchema = z.union([ConstValue, ParamValue, InputValue, RowValue, FormValue, SelectionValue]);
export type AppActionValue = z.infer<typeof AppActionValueSchema>;

// ---------------------------------------------------------------------------
// Sources (queries)
// ---------------------------------------------------------------------------

export const StudioFilterOpSchema = z.enum(["eq", "neq", "in", "gt", "gte", "lt", "lte", "ilike", "is_null"]);
export type StudioFilterOp = z.infer<typeof StudioFilterOpSchema>;

/** Server-side filter. A filter whose value resolves empty (unset input/param, "", []) is omitted. */
export const StudioQueryFilterSchema = z.strictObject({
  id: ItemIdSchema.optional(),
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
 * to parent rows where `row[field] == parentRow[parentField]`.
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
/** Aggregate over `resource` (`records_aggregate`), either grouped by `via.field` or ungrouped when `via` is omitted. */
export const StudioAggregateQuerySchema = z.strictObject({
  kind: z.literal("aggregate"),
  ...queryBase,
  via: StudioJoinSchema.optional(),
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
/** Any read-only MCP tool, with arguments from page params, filters or constants and a result path. */
export const AppToolSourceSchema = z.strictObject({
  kind: z.literal("tool"),
  pageId: PageIdSchema,
  connection: StudioConnectionIdSchema,
  tool: StudioToolNameSchema,
  args: z.record(StudioNameSchema, StudioQueryValueSchema).optional(),
  /** Path into the tool's structured result where rows or a record live, e.g. `data.items`. */
  resultPath: AppResultPathSchema.optional(),
  paging: z.strictObject({
    mode: z.enum(["page", "cursor", "none"]),
    pageArg: StudioNameSchema.optional(),
    pageSizeArg: StudioNameSchema.optional(),
    cursorArg: StudioNameSchema.optional(),
    nextCursorPath: AppResultPathSchema.optional(),
    totalPath: AppResultPathSchema.optional(),
    pageSize: z.number().int().min(1).max(STUDIO_LIMITS.maxPageSize).optional(),
  }).optional(),
  search: z.strictObject({ arg: StudioNameSchema }).optional(),
  sort: z.strictObject({ fieldArg: StudioNameSchema, dirArg: StudioNameSchema.optional() }).optional(),
});
/** Answer of a read-only automation (for data shaping or live scripted blocks). */
export const AppScriptSourceSchema = z.strictObject({
  kind: z.literal("script"),
  pageId: PageIdSchema,
  automationId: z.string().regex(/^[a-z0-9][a-z0-9_-]{1,79}$/, "invalid automation id"),
  /** Optional inline TypeScript/JavaScript source (carries migrated scripted pages across devices & Hub). */
  code: z.string().max(STUDIO_LIMITS.maxCodeChars).optional(),
  /** Optional original entry filename (e.g. "index.ts") for inline script transpilation. */
  entryFile: z.string().trim().min(1).max(120).optional(),
  args: z.record(StudioNameSchema, StudioQueryValueSchema).optional(),
  resultPath: AppResultPathSchema.optional(),
});

export const StudioQuerySchema = z.discriminatedUnion("kind", [
  StudioListQuerySchema,
  StudioLookupQuerySchema,
  StudioAggregateQuerySchema,
  StudioGetQuerySchema,
  AppToolSourceSchema,
  AppScriptSourceSchema,
]);
export type StudioQuery = z.infer<typeof StudioQuerySchema>;
export type StudioListQuery = z.infer<typeof StudioListQuerySchema>;
export type StudioLookupQuery = z.infer<typeof StudioLookupQuerySchema>;
export type StudioAggregateQuery = z.infer<typeof StudioAggregateQuerySchema>;
export type StudioGetQuery = z.infer<typeof StudioGetQuerySchema>;
export type AppToolSource = z.infer<typeof AppToolSourceSchema>;
export type AppScriptSource = z.infer<typeof AppScriptSourceSchema>;
export type StudioRecordsQuery = StudioListQuery | StudioLookupQuery | StudioAggregateQuery | StudioGetQuery;

export function isRecordsQuery(q: StudioQuery): q is StudioRecordsQuery {
  return q.kind === "list" || q.kind === "lookup" || q.kind === "aggregate" || q.kind === "get";
}

/** True when a query is joined to a parent list query via `q.via`. */
export function isJoinedQuery(q: StudioQuery): q is StudioLookupQuery | (StudioAggregateQuery & { via: StudioJoin }) {
  return (q.kind === "lookup" || q.kind === "aggregate") && Boolean(q.via);
}

/** Filters of a query (`get`, `tool` and `script` have no records filters array). */
export const studioQueryFilters = (q: StudioQuery): StudioQueryFilter[] =>
  q.kind === "list" || q.kind === "lookup" || q.kind === "aggregate" ? (q.filters ?? []) : [];

/** Query values referenced by a source (filters, get id, or tool/script args). */
export function queryInputValues(q: StudioQuery): { path: string; value: StudioQueryValue; op?: StudioFilterOp }[] {
  const out: { path: string; value: StudioQueryValue; op?: StudioFilterOp }[] = [];
  if (q.kind === "list" || q.kind === "lookup" || q.kind === "aggregate") {
    (q.filters ?? []).forEach((f, i) => out.push({ path: `filters.${i}.value`, value: f.value, op: f.op }));
  } else if (q.kind === "get") {
    out.push({ path: "id", value: q.id });
  } else if (q.kind === "tool" || q.kind === "script") {
    for (const [k, v] of Object.entries(q.args ?? {})) out.push({ path: `args.${k}`, value: v });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

const linkParams = z.record(StudioNameSchema, StudioLinkValueSchema);

/**
 * Where a click goes. Shared cross-app links address `hubAppId` so links keep
 * working on teammates' computers; `record` opens a custom page for that kind
 * if the app has one, else the auto-generated record page (`auto:`).
 */
export const StudioLinkSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("page"), pageId: PageIdSchema, params: linkParams.optional() }),
  z.strictObject({
    kind: z.literal("app"),
    appId: AppIdSchema.optional(),
    hubAppId: HubAppIdSchema.optional(),
    pageId: PageIdSchema.optional(),
    params: linkParams.optional(),
  }).refine((v) => Boolean(v.appId || v.hubAppId), "App link needs appId or hubAppId"),
  z.strictObject({
    kind: z.literal("record"),
    connection: StudioConnectionIdSchema,
    resource: StudioResourceSchema,
    id: StudioLinkValueSchema,
  }),
  z.strictObject({ kind: z.literal("site"), siteId: z.string().min(1).max(64) }),
  z.strictObject({ kind: z.literal("mailto") }),
  z.strictObject({ kind: z.literal("tel") }),
]);
export type StudioLink = z.infer<typeof StudioLinkSchema>;

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

export const StudioToneSchema = z.enum(["neutral", "accent", "success", "warning", "danger"]);
export type StudioTone = z.infer<typeof StudioToneSchema>;
const label = z.string().trim().min(1).max(80);

export const AppActionConfirmSchema = z.strictObject({
  title: z.string().trim().min(1).max(120),
  message: z.string().max(500).optional(),
  confirmLabel: z.string().trim().min(1).max(40).optional(),
  /** Only honored when the server marks the tool undo-able; never skipped for `code` parts. */
  skipIfUndoable: z.boolean().optional(),
});
export type AppActionConfirm = z.infer<typeof AppActionConfirmSchema>;

export const AppActionAfterSchema = z.strictObject({
  say: z.string().max(300).optional(),
  refresh: z.union([z.boolean(), z.array(QueryIdSchema).max(10)]).optional(),
  goTo: StudioLinkSchema.optional(),
});
export type AppActionAfter = z.infer<typeof AppActionAfterSchema>;

export const StudioRowConditionSchema = z.strictObject({
  field: StudioFieldPathSchema,
  op: z.enum(["eq", "neq", "in", "not_in", "is_null", "not_null"]),
  value: ScalarOrList.optional(),
});
export type StudioRowCondition = z.infer<typeof StudioRowConditionSchema>;

/** An action invoked by a button, table row, detail header, form, or declared `code` part. */
export const AppActionSchema = z.strictObject({
  id: ItemIdSchema.optional(),
  label: z.string().trim().min(1).max(60),
  connection: StudioConnectionIdSchema,
  tool: StudioToolNameSchema,
  input: z.record(StudioNameSchema, AppActionValueSchema),
  /** Optional `get` query on the page whose fields confirm text may reference. */
  record: QueryIdSchema.optional(),
  /** Optional row conditions: only show/run this action on rows where every condition holds. */
  when: z.array(StudioRowConditionSchema).max(STUDIO_LIMITS.maxConditions).optional(),
  confirm: AppActionConfirmSchema.optional(),
  after: AppActionAfterSchema.optional(),
  tone: z.enum(["neutral", "accent", "danger"]).optional(),
});
export type AppAction = z.infer<typeof AppActionSchema>;

// ---------------------------------------------------------------------------
// Components (parts)
// ---------------------------------------------------------------------------

export const StudioFormatSchema = z.enum(["text", "number", "date", "datetime", "badge", "mono"]);
export type StudioFormat = z.infer<typeof StudioFormatSchema>;

/** A table cell. `from` reads a lookup/aggregate joined to the table's list query. */
export const StudioColumnSchema = z.strictObject({
  id: ItemIdSchema.optional(),
  label,
  /** Field path, or for an aggregate source the metric key (e.g. `count`). */
  field: z.union([StudioFieldPathSchema, StudioMetricSchema]),
  from: QueryIdSchema.optional(),
  format: StudioFormatSchema.optional(),
  /** Optional explicit 3-letter ISO currency code (e.g. `INR`, `USD`, `JPY`, `KWD`). */
  currency: z.string().trim().regex(/^[A-Z]{3}$/).optional(),
  /** Offer this column as a sort key (own, non-dotted fields only). */
  sortable: z.boolean().optional(),
  link: StudioLinkSchema.optional(),
});
export type StudioColumn = z.infer<typeof StudioColumnSchema>;

export const StudioTimeWindowSchema = z.strictObject({
  field: StudioFieldPathSchema,
  fromMinutes: z.number().int().min(-525_600).max(525_600).optional(),
  toMinutes: z.number().int().min(-525_600).max(525_600).optional(),
});
export type StudioTimeWindow = z.infer<typeof StudioTimeWindowSchema>;

/** One confirmed write over selected table rows, sent as a single call. */
export const StudioBatchActionSchema = z.strictObject({
  id: ItemIdSchema.optional(),
  label: z.string().trim().min(1).max(60),
  connection: StudioConnectionIdSchema,
  tool: StudioToolNameSchema,
  /** Tool arguments; exactly one holds `{ selection: true }`. */
  input: z.record(StudioNameSchema, StudioActionValueSchema),
  maxSelected: z.number().int().min(1).max(STUDIO_LIMITS.maxSelection).optional(),
  record: QueryIdSchema.optional(),
  window: StudioTimeWindowSchema.optional(),
  confirm: z.strictObject({
    title: z.string().trim().min(1).max(120),
    message: z.string().max(500).optional(),
    confirmLabel: z.string().trim().min(1).max(40).optional(),
  }),
  tone: z.enum(["neutral", "accent", "danger"]).optional(),
});
export type StudioBatchAction = z.infer<typeof StudioBatchActionSchema>;

export const StudioRowButtonSchema = z.strictObject({
  id: ItemIdSchema.optional(),
  label: z.string().trim().min(1).max(40),
  link: StudioLinkSchema.optional(),
  action: AppActionSchema.optional(),
  /** Optional row conditions: only show this button on rows where every condition holds. */
  when: z.array(StudioRowConditionSchema).max(STUDIO_LIMITS.maxConditions).optional(),
  tone: z.enum(["neutral", "accent", "danger"]).optional(),
}).refine((b) => Boolean(b.link || b.action), "A row button needs a link or an action");
export type StudioRowButton = z.infer<typeof StudioRowButtonSchema>;

export const StudioFilterInputSchema = z.strictObject({
  id: ItemIdSchema.optional(),
  key: StudioNameSchema,
  label,
  input: z.enum(["text", "number", "date", "select"]),
  options: z
    .array(z.strictObject({ label, value: z.union([z.string().max(200), z.number().finite()]) }))
    .max(100)
    .optional(),
});
export type StudioFilterInput = z.infer<typeof StudioFilterInputSchema>;

export const StudioDetailFieldSchema = z.strictObject({
  id: ItemIdSchema.optional(),
  label,
  field: StudioFieldPathSchema,
  format: StudioFormatSchema.optional(),
  /** Optional explicit 3-letter ISO currency code (e.g. `INR`, `USD`, `JPY`, `KWD`). */
  currency: z.string().trim().regex(/^[A-Z]{3}$/).optional(),
  link: StudioLinkSchema.optional(),
});
export type StudioDetailField = z.infer<typeof StudioDetailFieldSchema>;

export const StudioFiltersComponentSchema = z.strictObject({
  type: z.literal("filters"),
  fields: z.array(StudioFilterInputSchema).max(STUDIO_LIMITS.maxFilterInputs),
});

export const StudioDetailComponentSchema = z.strictObject({
  type: z.literal("detail"),
  /** A `get`, `tool` or `script` query on the same page. */
  query: QueryIdSchema.optional(),
  titleField: StudioFieldPathSchema.optional(),
  fields: z.array(StudioDetailFieldSchema).max(STUDIO_LIMITS.maxColumns),
  actions: z.array(AppActionSchema).max(STUDIO_LIMITS.maxDetailActions).optional(),
  emptyText: z.string().max(200).optional(),
  errorText: z.string().max(200).optional(),
});

export const StudioTableComponentSchema = z.strictObject({
  type: z.literal("table"),
  title: z.string().trim().max(120).optional(),
  /** A `list`, `tool` or `script` query on the same page; at most one table per list query. */
  query: QueryIdSchema.optional(),
  columns: z.array(StudioColumnSchema).max(STUDIO_LIMITS.maxColumns),
  rowIdField: StudioFieldPathSchema.optional(),
  rowLink: StudioLinkSchema.optional(),
  rowButtons: z.array(StudioRowButtonSchema).max(STUDIO_LIMITS.maxRowButtons).optional(),
  selection: z.strictObject({ when: z.array(StudioRowConditionSchema).max(STUDIO_LIMITS.maxConditions).optional() }).optional(),
  batchAction: StudioBatchActionSchema.optional(),
  emptyText: z.string().max(200).optional(),
  errorText: z.string().max(200).optional(),
});

// ---------------------------------------------------------------------------
// Forms
// ---------------------------------------------------------------------------

const choiceValue = z.union([z.string().min(1).max(200), z.number().finite()]);
export const StudioInputValueSchema = z.union([StudioScalarSchema, z.array(choiceValue).max(STUDIO_LIMITS.maxConstList)]);
export type StudioInputValue = z.infer<typeof StudioInputValueSchema>;
export const StudioOptionSchema = z.strictObject({ label, value: choiceValue });
export type StudioOption = z.infer<typeof StudioOptionSchema>;

export const AppFormFieldSchema = z.strictObject({
  id: ItemIdSchema,
  name: StudioNameSchema,
  label,
  input: z.enum(["text", "textarea", "number", "boolean", "date", "datetime", "select", "multiselect", "record", "file", "photo"]),
  required: z.boolean().optional(),
  help: z.string().max(300).optional(),
  placeholder: z.string().max(200).optional(),
  defaultValue: StudioScalarSchema.optional(),
  options: z.array(StudioOptionSchema).max(STUDIO_LIMITS.maxConstList).optional(),
  /** Record id picker backed by another resource on a connection. */
  lookup: z.strictObject({
    connection: StudioConnectionIdSchema,
    resource: StudioResourceSchema,
    labelField: StudioFieldPathSchema,
    valueField: StudioFieldPathSchema.optional(),
  }).optional(),
  accept: z.string().max(200).optional(),
});
export type AppFormField = z.infer<typeof AppFormFieldSchema>;

export const AppFormComponentSchema = z.strictObject({
  type: z.literal("form"),
  title: z.string().trim().max(120).optional(),
  description: z.string().max(400).optional(),
  connection: StudioConnectionIdSchema,
  tool: StudioToolNameSchema,
  /** Optional `get` query on the page that supplies initial values for editing. */
  record: QueryIdSchema.optional(),
  /** Fixed or page-param arguments sent alongside form fields. */
  fixedInput: z.record(StudioNameSchema, z.union([ConstValue, ParamValue, RowValue])).optional(),
  fields: z.array(AppFormFieldSchema).max(STUDIO_LIMITS.maxFormFields),
  submitLabel: z.string().trim().min(1).max(40).optional(),
  confirm: AppActionConfirmSchema.optional(),
  after: AppActionAfterSchema.optional(),
  errorText: z.string().max(200).optional(),
});
export type AppFormComponent = z.infer<typeof AppFormComponentSchema>;

// ---------------------------------------------------------------------------
// Containers (parts that hold parts)
// ---------------------------------------------------------------------------

export const AppSectionComponentSchema = z.strictObject({
  type: z.literal("section"),
  title: z.string().trim().max(120).optional(),
  description: z.string().max(400).optional(),
  collapsible: z.boolean().optional(),
  collapsed: z.boolean().optional(),
  children: z.array(ComponentIdSchema).max(STUDIO_LIMITS.maxComponentsPerPage),
});
export type AppSectionComponent = z.infer<typeof AppSectionComponentSchema>;

export const AppTabSchema = z.strictObject({
  id: ItemIdSchema,
  label,
  icon: z.string().trim().max(40).optional(),
  children: z.array(ComponentIdSchema).max(STUDIO_LIMITS.maxComponentsPerPage),
});
export type AppTab = z.infer<typeof AppTabSchema>;

export const AppTabsComponentSchema = z.strictObject({
  type: z.literal("tabs"),
  label: label.optional(),
  tabs: z.array(AppTabSchema).min(1).max(STUDIO_LIMITS.maxTabs),
});
export type AppTabsComponent = z.infer<typeof AppTabsComponentSchema>;

export const AppColumnPanelSchema = z.strictObject({
  id: ItemIdSchema,
  span: z.number().int().min(1).max(12).optional(),
  children: z.array(ComponentIdSchema).max(STUDIO_LIMITS.maxComponentsPerPage),
});
export type AppColumnPanel = z.infer<typeof AppColumnPanelSchema>;

export const AppColumnsComponentSchema = z.strictObject({
  type: z.literal("columns"),
  columns: z.array(AppColumnPanelSchema).min(1).max(STUDIO_LIMITS.maxColumnPanels),
});
export type AppColumnsComponent = z.infer<typeof AppColumnsComponentSchema>;

export const AppDialogComponentSchema = z.strictObject({
  type: z.literal("dialog"),
  title: z.string().trim().min(1).max(120),
  description: z.string().max(400).optional(),
  triggerLabel: z.string().trim().min(1).max(60).optional(),
  triggerTone: StudioToneSchema.optional(),
  children: z.array(ComponentIdSchema).max(STUDIO_LIMITS.maxComponentsPerPage),
});
export type AppDialogComponent = z.infer<typeof AppDialogComponentSchema>;

// ---------------------------------------------------------------------------
// Sandboxed `code` part, record history/comments, media (file & photo)
// ---------------------------------------------------------------------------

/** Own HTML/JS rendered in the one sandbox of the chat contract, with data in and declared actions out. */
export const AppCodeComponentSchema = z.strictObject({
  type: z.literal("code"),
  title: z.string().trim().max(120).optional(),
  html: z.string().max(STUDIO_LIMITS.maxCodeChars).optional(),
  js: z.string().max(STUDIO_LIMITS.maxCodeChars).optional(),
  css: z.string().max(STUDIO_LIMITS.maxCodeChars).optional(),
  /** Named read-only queries on the same page passed into the sandbox as initial data. */
  sources: z.record(StudioNameSchema, QueryIdSchema).optional(),
  /** Only declared app actions (`doc.actions`) may be called by this code part. */
  actions: z.array(ActionIdSchema).max(STUDIO_LIMITS.maxActions).optional(),
  height: z.number().int().min(80).max(1200).optional(),
  /** ISO timestamp when kept as a non-live snapshot from chat (shown honestly with "Make it live"). */
  snapshotAt: z.string().max(64).optional(),
  /** Plain-text fallback shown offline, in search, or if the sandbox throws. */
  fallback: z.string().trim().min(1).max(2000),
});
export type AppCodeComponent = z.infer<typeof AppCodeComponentSchema>;

/** Live structured UI blocks produced by a strictly read-only `kind: "script"` source (`render(ctx)` / `run(ctx)`). Interactive buttons/forms name declared `doc.actions`. */
export const AppBlocksComponentSchema = z.strictObject({
  type: z.literal("blocks"),
  title: z.string().trim().max(120).optional(),
  query: QueryIdSchema.optional(),
  emptyText: z.string().max(200).optional(),
  errorText: z.string().max(200).optional(),
});
export type AppBlocksComponent = z.infer<typeof AppBlocksComponentSchema>;

export const AppRecordHistoryComponentSchema = z.strictObject({
  type: z.literal("recordHistory"),
  label: label.optional(),
  connection: StudioConnectionIdSchema,
  resource: StudioResourceSchema,
  query: QueryIdSchema.optional(),
  recordId: StudioLinkValueSchema.optional(),
  emptyText: z.string().max(200).optional(),
  errorText: z.string().max(200).optional(),
});
export type AppRecordHistoryComponent = z.infer<typeof AppRecordHistoryComponentSchema>;

export const AppRecordCommentsComponentSchema = z.strictObject({
  type: z.literal("recordComments"),
  label: label.optional(),
  connection: StudioConnectionIdSchema,
  resource: StudioResourceSchema,
  query: QueryIdSchema.optional(),
  recordId: StudioLinkValueSchema.optional(),
  allowAdd: z.boolean().optional(),
  allowDelete: z.boolean().optional(),
  emptyText: z.string().max(200).optional(),
  errorText: z.string().max(200).optional(),
});
export type AppRecordCommentsComponent = z.infer<typeof AppRecordCommentsComponentSchema>;

/** Apply the same URL policy to both literal image/media sources and bound values. */
export function studioImageSource(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 2048 || !/^https:\/\/[^\s/]+/i.test(value)) return undefined;
  if (/[\u0000-\u001f\u007f]/.test(value) || hasBidiControls(value)) return undefined;
  try {
    const url = new URL(value);
    if (!url.username && !url.password && url.protocol === "https:" && !isLocalOrPrivateHost(url.hostname)) return url.href;
  } catch { /* An invalid binding produces an empty image. */ }
  return undefined;
}

export const AppMediaComponentSchema = z.strictObject({
  type: z.literal("media"),
  kind: z.enum(["photo", "file"]),
  label,
  query: QueryIdSchema.optional(),
  valueField: StudioFieldPathSchema.optional(),
  altField: StudioFieldPathSchema.optional(),
  src: z.string().max(2048).refine((s) => !!studioImageSource(s), "use an HTTPS URL without credentials").optional(),
  height: z.number().int().min(16).max(1000).optional(),
  downloadable: z.boolean().optional(),
  emptyText: z.string().max(200).optional(),
});
export type AppMediaComponent = z.infer<typeof AppMediaComponentSchema>;

// ---------------------------------------------------------------------------
// Widgets (standalone controls, content, buttons, metrics, collections, charts, maps, record views)
// ---------------------------------------------------------------------------

const widget = { type: z.literal("widget"), label };
const query = QueryIdSchema.optional();
const valueField = StudioFieldPathSchema.optional();
const labelField = StudioFieldPathSchema.optional();
const categoryField = StudioFieldPathSchema.optional();
const tone = StudioToneSchema.optional();
const link = StudioLinkSchema.optional();

export const StudioPinIconSchema = z.enum(["pin", "dot", "star", "home", "flag", "truck", "store", "person"]);
export type StudioPinIcon = z.infer<typeof StudioPinIconSchema>;
const coordinates = { lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) };
const color = z.string().regex(/^#[\da-f]{6}$/i, "use a six-digit hex color");
const icon = StudioPinIconSchema.optional();
export const StudioMapPinSchema = z.strictObject({ ...coordinates, label, category: label.optional(), color: color.optional(), icon });
export type StudioMapPin = z.infer<typeof StudioMapPinSchema>;
export const StudioMapStyleSchema = z.strictObject({ category: label, color, icon });
export type StudioMapStyle = z.infer<typeof StudioMapStyleSchema>;
export const StudioMapWidgetSchema = z.strictObject({
  ...widget, kind: z.literal("map"), query, labelField, categoryField, link,
  latField: StudioFieldPathSchema.optional(),
  lngField: StudioFieldPathSchema.optional(),
  pins: z.array(StudioMapPinSchema).max(STUDIO_LIMITS.maxPins).optional(),
  styles: z.array(StudioMapStyleSchema).max(STUDIO_LIMITS.maxPinStyles).optional(),
  center: z.strictObject(coordinates).optional(),
  zoom: z.number().int().min(0).max(22).optional(),
  height: z.number().int().min(120).max(1000).optional(),
  route: z.enum(["none", "line", "directions"]).optional(),
  travelMode: z.enum(["driving", "walking", "bicycling", "transit"]).optional(),
});
export type StudioMapWidget = z.infer<typeof StudioMapWidgetSchema>;

export const STUDIO_RECORD_WIDGET_KINDS = ["calendar", "timeline", "recordTabs", "accordion", "tagList", "jsonExplorer", "codeViewer"] as const;
export type StudioRecordWidgetKind = (typeof STUDIO_RECORD_WIDGET_KINDS)[number];
export const StudioRecordWidgetSchema = z.strictObject({
  ...widget, kind: z.enum(STUDIO_RECORD_WIDGET_KINDS), query, labelField, valueField, categoryField, link,
});
export type StudioRecordWidget = z.infer<typeof StudioRecordWidgetSchema>;
export const STUDIO_RECORD_WIDGET_REQUIRED: Record<StudioRecordWidgetKind, readonly ("labelField" | "valueField")[]> = {
  calendar: ["labelField", "valueField"],
  timeline: ["labelField", "valueField"],
  recordTabs: ["labelField"],
  accordion: ["labelField"],
  tagList: ["labelField"],
  jsonExplorer: ["valueField"],
  codeViewer: ["valueField"],
};

export const StudioWidgetComponentSchema = z.discriminatedUnion("kind", [
  z.strictObject({ ...widget, kind: z.enum(["switch", "checkbox"]) }),
  z.strictObject({
    ...widget, kind: z.enum(["textInput", "search", "textarea", "date", "time", "dateTime", "dateRange", "email", "color"]),
    placeholder: z.string().max(200).optional(),
  }),
  z.strictObject({
    ...widget, kind: z.enum(["number", "slider", "rating"]),
    min: z.number().finite().optional(), max: z.number().finite().optional(), step: z.number().positive().optional(),
  }),
  z.strictObject({
    ...widget, kind: z.enum(["select", "multiselect", "radio", "segmented"]), query, labelField, valueField,
    options: z.array(StudioOptionSchema).max(STUDIO_LIMITS.maxConstList).optional(),
  }),
  z.strictObject({
    ...widget, kind: z.enum(["heading", "markdown", "badge", "alert"]), query, valueField, tone,
    text: z.string().max(4000),
  }),
  z.strictObject({ ...widget, kind: z.enum(["divider", "spacer"]), height: z.number().int().min(1).max(500).optional() }),
  z.strictObject({
    ...widget, kind: z.literal("button"),
    action: z.enum(["link", "refresh", "reset", "tool"]),
    link,
    toolAction: AppActionSchema.optional(),
    actionId: ActionIdSchema.optional(),
    tone,
  }),
  z.strictObject({
    ...widget, kind: z.enum(["progress", "stat"]), query,
    valueField: z.union([StudioFieldPathSchema, StudioMetricSchema]).optional(),
    tone,
    value: z.number().finite().optional(), max: z.number().positive().optional(), unit: z.string().max(20).optional(),
    prefix: z.string().max(12).optional(),
    decimals: z.number().int().min(0).max(6).optional(),
    text: z.string().max(80).optional(),
    /** ISO timestamp when kept as a non-live snapshot from chat (shown honestly as "From …"). */
    snapshotAt: z.string().max(64).optional(),
  }),
  z.strictObject({
    ...widget, kind: z.enum(["list", "cards", "kanban"]), query, labelField, valueField, categoryField, link,
    emptyText: z.string().max(200).optional(),
    errorText: z.string().max(200).optional(),
  }),
  z.strictObject({ ...widget, kind: z.enum(["barChart", "lineChart", "areaChart", "pieChart", "donutChart"]), query, labelField, valueField, tone }),
  StudioMapWidgetSchema,
  StudioRecordWidgetSchema,
]);
export type StudioWidgetComponent = z.infer<typeof StudioWidgetComponentSchema>;
export type StudioWidgetKind = StudioWidgetComponent["kind"];

const recordKinds: ReadonlySet<string> = new Set(STUDIO_RECORD_WIDGET_KINDS);
export function isStudioRecordWidget(component: StudioWidgetComponent): component is StudioRecordWidget {
  return recordKinds.has(component.kind);
}

// App-local definitions are finite layouts of display parts.
export const StudioDefinitionPropSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("text"), default: z.string().max(500) }),
  z.strictObject({ type: z.literal("number"), default: z.number().finite() }),
  z.strictObject({ type: z.literal("boolean"), default: z.boolean() }),
]);
export type StudioDefinitionProp = z.infer<typeof StudioDefinitionPropSchema>;
export const StudioDefinitionPartSchema = z.strictObject({
  kind: z.enum(["heading", "text", "badge", "stat", "progress", "alert", "divider", "spacer"]),
  prop: StudioNameSchema.optional(), label: label.optional(), tone, max: z.number().positive().optional(),
});
export type StudioDefinitionPart = z.infer<typeof StudioDefinitionPartSchema>;
export const StudioDefinitionSchema = z.strictObject({
  name: label, description: z.string().max(500).optional(), layout: z.enum(["stack", "row", "grid"]),
  props: z.record(StudioNameSchema, StudioDefinitionPropSchema),
  parts: z.array(StudioDefinitionPartSchema).min(1).max(STUDIO_LIMITS.maxDefinitionParts),
});
export type StudioDefinition = z.infer<typeof StudioDefinitionSchema>;
export const StudioCustomComponentSchema = z.strictObject({
  type: z.literal("custom"), definitionId: DefinitionIdSchema, query,
  props: z.record(StudioNameSchema, StudioScalarSchema).optional(),
  fields: z.record(StudioNameSchema, StudioFieldPathSchema).optional(),
});
export type StudioCustomComponent = z.infer<typeof StudioCustomComponentSchema>;

export const StudioComponentSchema = z.discriminatedUnion("type", [
  StudioFiltersComponentSchema,
  StudioDetailComponentSchema,
  StudioTableComponentSchema,
  AppFormComponentSchema,
  AppSectionComponentSchema,
  AppTabsComponentSchema,
  AppColumnsComponentSchema,
  AppDialogComponentSchema,
  AppCodeComponentSchema,
  AppBlocksComponentSchema,
  AppRecordHistoryComponentSchema,
  AppRecordCommentsComponentSchema,
  AppMediaComponentSchema,
  StudioWidgetComponentSchema,
  StudioCustomComponentSchema,
]);
export type StudioComponent = z.infer<typeof StudioComponentSchema>;
export type StudioComponentType = StudioComponent["type"];
export type StudioFiltersComponent = z.infer<typeof StudioFiltersComponentSchema>;
export type StudioDetailComponent = z.infer<typeof StudioDetailComponentSchema>;
export type StudioTableComponent = z.infer<typeof StudioTableComponentSchema>;
export type AppContainerComponent = AppSectionComponent | AppTabsComponent | AppColumnsComponent | AppDialogComponent;

export function isContainerComponent(c: StudioComponent): c is AppContainerComponent {
  return c.type === "section" || c.type === "tabs" || c.type === "columns" || c.type === "dialog";
}

/** Child slots of a container component (empty for non-containers). */
export function componentChildSlots(c: StudioComponent): { slotId?: ItemId; children: ComponentId[] }[] {
  switch (c.type) {
    case "section":
    case "dialog":
      return [{ children: c.children }];
    case "tabs":
      return c.tabs.map((t) => ({ slotId: t.id, children: t.children }));
    case "columns":
      return c.columns.map((col) => ({ slotId: col.id, children: col.children }));
    default:
      return [];
  }
}

/** Direct child component ids of a component (empty for non-containers). */
export function componentDirectChildren(c: StudioComponent): ComponentId[] {
  return componentChildSlots(c).flatMap((s) => s.children);
}

// ---------------------------------------------------------------------------
// Pages and the App document
// ---------------------------------------------------------------------------

export const StudioPageParamSchema = z.strictObject({
  type: z.enum(["string", "number", "id"]),
  required: z.boolean().optional(),
});
export type StudioPageParam = z.infer<typeof StudioPageParamSchema>;

export const StudioPageSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  params: z.record(StudioNameSchema, StudioPageParamSchema).optional(),
  /** Ordered top-level component ids on this page. */
  components: z.array(ComponentIdSchema).max(STUDIO_LIMITS.maxComponentsPerPage, {
    error: `A page can hold up to ${STUDIO_LIMITS.maxComponentsPerPage} components. Add a page or remove a component to make room.`,
  }),
  /** Page an explicit Back control returns to. */
  returnTo: PageIdSchema.optional(),
  emptyText: z.string().max(200).optional(),
  errorText: z.string().max(200).optional(),
});
export type StudioPage = z.infer<typeof StudioPageSchema>;

export const AppKeptSourceSummarySchema = z.strictObject({
  server: z.string().trim().min(1).max(64),
  tool: z.string().trim().min(1).max(128),
  arguments: z.record(z.string(), z.unknown()).optional(),
  resultPath: z.string().trim().min(1).max(200).optional(),
  summary: z.string().max(600).optional(),
});
export type AppKeptSourceSummary = z.infer<typeof AppKeptSourceSummarySchema>;

export const AppKeptUnprovenPartSchema = z.strictObject({
  componentId: ComponentIdSchema,
  label: z.string().trim().min(1).max(120),
  kind: z.enum(["stat", "progress", "table", "chart", "detail", "html", "code"]),
  expectedValue: z.string().max(200).optional(),
  expectedColumns: z.array(z.string().max(80)).max(30).optional(),
  expectedRows: z.array(z.record(z.string(), z.unknown())).max(50).optional(),
  reason: z.string().max(300).optional(),
});
export type AppKeptUnprovenPart = z.infer<typeof AppKeptUnprovenPartSchema>;

/** Provenance retained when an app was kept from chat, so "Make it live" knows exact frozen parts & tool answers. */
export const AppKeptContextSchema = z.strictObject({
  at: z.string().max(64),
  chatUiId: z.string().max(64).optional(),
  sources: z.array(AppKeptSourceSummarySchema).max(8),
  unprovenParts: z.array(AppKeptUnprovenPartSchema).max(40),
});
export type AppKeptContext = z.infer<typeof AppKeptContextSchema>;

export const AppDocSchema = z.strictObject({
  schemaVersion: z.literal(APP_SCHEMA_VERSION),
  id: AppIdSchema,
  name: z.string().trim().min(1).max(120),
  icon: z.string().trim().max(40).optional(),
  description: z.string().max(500).optional(),
  /** Monotonic local edit revision (kept for Studio compatibility). */
  revision: z.number().int().nonnegative(),
  /** Connections this app needs, keyed by slot id; never holds keys or secrets. */
  connections: z.record(StudioConnectionIdSchema, AppConnectionSlotSchema).optional(),
  homePageId: PageIdSchema,
  pages: z.record(PageIdSchema, StudioPageSchema),
  components: z.record(ComponentIdSchema, StudioComponentSchema),
  queries: z.record(QueryIdSchema, StudioQuerySchema),
  /** Declared actions (used by `code` parts and action buttons). */
  actions: z.record(ActionIdSchema, AppActionSchema).optional(),
  definitions: z.record(DefinitionIdSchema, StudioDefinitionSchema).optional(),
  /** Optional chat-keep provenance used by "Make it live" and live proof checks. */
  keptFrom: AppKeptContextSchema.optional(),
});
export type AppDoc = z.infer<typeof AppDocSchema>;

const SNAPSHOT_DATE_MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

export interface AppFrozenDataPart {
  componentId: ComponentId;
  label: string;
  kind: "stat" | "progress" | "code";
  snapshotAt?: string;
}

/** Collect snapshot parts on an app (parts with `snapshotAt` that are not bound to a live query/source). */
export function appSnapshotParts(doc: AppDoc): { componentId: ComponentId; label: string; snapshotAt: string; kind: "code" | "stat" | "progress" }[] {
  const out: { componentId: ComponentId; label: string; snapshotAt: string; kind: "code" | "stat" | "progress" }[] = [];
  for (const [cid, c] of Object.entries(doc.components) as [ComponentId, StudioComponent][]) {
    if (c.type === "code" && c.snapshotAt && Object.keys(c.sources ?? {}).length === 0) {
      out.push({ componentId: cid, label: c.title || doc.name, snapshotAt: c.snapshotAt, kind: "code" });
    } else if (c.type === "widget" && (c.kind === "stat" || c.kind === "progress") && c.snapshotAt && !c.query) {
      out.push({ componentId: cid, label: c.label, snapshotAt: c.snapshotAt, kind: c.kind });
    }
  }
  return out;
}

/**
 * Collect every part on an app that embeds literal saved/frozen data (snapshot stats/progress,
 * snapshot code parts, or unbound code parts containing kept chat data or literal HTML tables).
 * Never over-warns on normal query filter constants or static copy/headings.
 */
export function appFrozenDataParts(doc: AppDoc): AppFrozenDataPart[] {
  const out: AppFrozenDataPart[] = [];
  const seen = new Set<ComponentId>();
  const add = (part: AppFrozenDataPart) => {
    if (seen.has(part.componentId)) return;
    seen.add(part.componentId);
    out.push(part);
  };
  for (const snap of appSnapshotParts(doc)) {
    add(snap);
  }
  for (const [cid, c] of Object.entries(doc.components) as [ComponentId, StudioComponent][]) {
    if (seen.has(cid)) continue;
    if (c.type === "code" && Object.keys(c.sources ?? {}).length === 0) {
      const hasKeptData = Boolean(c.js?.includes("__keptChatData") || c.html?.includes("__keptChatData"));
      const hasSnapshotMarkup = Boolean(c.html && (/class=["'][^"']*snap-card/i.test(c.html) || /<table\b/i.test(c.html)));
      if (hasKeptData || hasSnapshotMarkup) {
        add({
          componentId: cid,
          label: c.title || doc.name,
          kind: "code",
          ...(c.snapshotAt ? { snapshotAt: c.snapshotAt } : {}),
        });
      }
    }
  }
  return out;
}

function formatDayMonth(iso: string | undefined): string | undefined {
  if (!iso) return undefined;
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return undefined;
  return `${d.getDate()} ${SNAPSHOT_DATE_MONTHS[d.getMonth()] ?? ""}`;
}

/**
 * Plain-English share warning naming frozen parts and the date they were saved.
 * Returns null when the app has no frozen data parts.
 */
export function formatFrozenShareWarning(
  doc: AppDoc,
): { parts: AppFrozenDataPart[]; dateLabel?: string; sentence: string } | null {
  const parts = appFrozenDataParts(doc);
  if (parts.length === 0) return null;
  const stamps = parts
    .map((p) => p.snapshotAt)
    .filter((s): s is string => Boolean(s))
    .sort();
  const dateLabel = formatDayMonth(stamps[0] ?? doc.keptFrom?.at);
  const names = parts.map((p) => p.label).join(", ");
  const sentence = dateLabel
    ? `These parts hold numbers and rows saved on ${dateLabel} and everybody will see them: ${names}.`
    : `These parts hold saved numbers and rows and everybody will see them: ${names}.`;
  return { parts, ...(dateLabel ? { dateLabel } : {}), sentence };
}

/**
 * Detect local-only chat/recording fields (`keptFrom`, `recordedAnswer`) anywhere in a raw or parsed AppDoc.
 * Used by the Hub and Git pre-receive hook to refuse documents that still carry personal provenance.
 */
export function findLocalOnlyAppFields(raw: unknown): string[] {
  const issues: string[] = [];
  const seen = new Set<string>();
  const walk = (val: unknown, path: string, depth: number) => {
    if (depth > 16 || val === null || val === undefined || typeof val !== "object") return;
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) walk(val[i], `${path}[${i}]`, depth + 1);
      return;
    }
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      const nextPath = path ? `${path}.${k}` : k;
      if (k === "keptFrom" || k === "recordedAnswer") {
        if (!seen.has(nextPath)) {
          seen.add(nextPath);
          issues.push(`Remove local-only field "${nextPath}" before sharing this app.`);
        }
        continue;
      }
      walk(v, nextPath, depth + 1);
    }
  };
  walk(raw, "", 0);
  return issues;
}

function deepStripLocalOnlyKeys<T>(val: T, depth = 0): T {
  if (depth > 16 || val === null || val === undefined || typeof val !== "object") return val;
  if (Array.isArray(val)) return val.map((item) => deepStripLocalOnlyKeys(item, depth + 1)) as unknown as T;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (k === "keptFrom" || k === "recordedAnswer") continue;
    out[k] = deepStripLocalOnlyKeys(v, depth + 1);
  }
  return out as T;
}

/** Remove a component id from every page and container in `doc`, pruning containers that become empty. */
function detachComponentAndPruneContainers(doc: AppDoc, targetIds: ReadonlySet<ComponentId>): void {
  const removeIds = new Set<ComponentId>(targetIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const page of Object.values(doc.pages)) {
      const before = page.components.length;
      page.components = page.components.filter((id) => !removeIds.has(id));
      if (page.components.length !== before) changed = true;
    }
    for (const [cid, c] of Object.entries(doc.components) as [ComponentId, StudioComponent][]) {
      if (removeIds.has(cid)) continue;
      if (c.type === "section" || c.type === "dialog") {
        const had = c.children.length;
        c.children = c.children.filter((id) => !removeIds.has(id));
        if (had > 0 && c.children.length === 0) {
          removeIds.add(cid);
          changed = true;
        }
      } else if (c.type === "columns") {
        const hadPanels = c.columns.length;
        for (const col of c.columns) col.children = col.children.filter((id) => !removeIds.has(id));
        c.columns = c.columns.filter((col) => col.children.length > 0);
        if (hadPanels > 0 && c.columns.length === 0) {
          removeIds.add(cid);
          changed = true;
        }
      } else if (c.type === "tabs") {
        const hadTabs = c.tabs.length;
        for (const tab of c.tabs) tab.children = tab.children.filter((id) => !removeIds.has(id));
        c.tabs = c.tabs.filter((tab) => tab.children.length > 0);
        if (hadTabs > 0 && c.tabs.length === 0) {
          removeIds.add(cid);
          changed = true;
        }
      }
    }
  }
  for (const cid of removeIds) {
    delete doc.components[cid];
  }
}

/**
 * The ONE canonical outbound sanitizer for an `AppDoc` leaving the person (sharing, Hub, Git, export).
 * - Always strips `keptFrom` and any `recordedAnswer` fields.
 * - When `frozenParts` is `"omit"` (the safe default), removes all frozen snapshot/data parts and prunes
 *   containers left empty by their removal.
 * - When `frozenParts` is `"include"`, keeps frozen parts as chosen by the user while still stripping
 *   all local-only `keptFrom` / `recordedAnswer` metadata.
 */
export function prepareAppDocForSharing(
  doc: AppDoc,
  opts: { frozenParts?: "omit" | "include" } = {},
): AppDoc {
  const cleaned = deepStripLocalOnlyKeys(structuredClone(doc));
  delete cleaned.keptFrom;

  if ((opts.frozenParts ?? "omit") === "omit") {
    const frozenIds = new Set(appFrozenDataParts(cleaned).map((p) => p.componentId));
    if (frozenIds.size > 0) {
      detachComponentAndPruneContainers(cleaned, frozenIds);
    }
  }

  return canonicalAppDoc(cleaned);
}

const KEPT_FROM_META_KEYS = new Set([
  "at", "chatUiId", "componentId", "kind", "label", "connection", "tool", "resource", "sampleKeys", "id",
]);

/**
 * Scrub local-only fields (`keptFrom`, `recordedAnswer`) and any recorded personal values from
 * `doc.keptFrom` out of outbound text (release notes, change lists, reported issue details).
 */
export function sanitizeOutboundAppText(text: string, doc?: AppDoc): string {
  if (!text) return text;
  let out = text
    .replace(/"keptFrom"\s*:\s*(?:\{[\s\S]*?\}|\[[\s\S]*?\]|"[^"]*"|null)/gi, '"keptFrom":"[omitted]"')
    .replace(/"recordedAnswer"\s*:\s*(?:\{[\s\S]*?\}|\[[\s\S]*?\]|"[^"]*"|null)/gi, '"recordedAnswer":"[omitted]"')
    .replace(/\b(?:keptFrom|recordedAnswer)\b/g, "[omitted]");

  if (doc?.keptFrom) {
    const sensitive = new Set<string>();
    const walk = (val: unknown, key: string, depth: number) => {
      if (depth > 10 || val === null || val === undefined) return;
      if (typeof val === "string") {
        if (KEPT_FROM_META_KEYS.has(key)) return;
        const trimmed = val.trim();
        // Only redact specific literal strings (length >= 6) so we don't mangle ordinary short words/numbers.
        if (trimmed.length >= 6) sensitive.add(trimmed);
        return;
      }
      if (Array.isArray(val)) {
        for (const item of val) walk(item, key, depth + 1);
        return;
      }
      if (typeof val === "object") {
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          walk(v, k, depth + 1);
        }
      }
    };
    walk(doc.keptFrom, "", 0);
    // Redact longest tokens first so substrings never leave fragments behind.
    for (const token of [...sensitive].sort((a, b) => b.length - a.length)) {
      if (out.includes(token)) {
        out = out.split(token).join("[omitted]");
      }
    }
  }
  return out;
}

/** Build a ready Changing-chat request naming the exact frozen parts and tool answers they came from. */
export function buildMakeItLivePrompt(doc: AppDoc, targetComponentId?: ComponentId): string {
  const kept = doc.keptFrom;
  const snapParts = appSnapshotParts(doc);
  const chosenUnproven = kept?.unprovenParts.filter(
    (p) => !targetComponentId || p.componentId === targetComponentId,
  ) ?? [];
  const chosenSnaps = snapParts.filter(
    (p) => !targetComponentId || p.componentId === targetComponentId,
  );

  const lines: string[] = [];
  if (targetComponentId) {
    const one = chosenUnproven[0] ?? chosenSnaps[0];
    lines.push(`Make "${one?.label ?? doc.name}" live in "${doc.name}" by wiring it to the right live read-only source.`);
  } else {
    lines.push(`Make the frozen parts of "${doc.name}" live by wiring each one to the right live read-only source.`);
  }

  if (chosenUnproven.length > 0) {
    lines.push("", "Parts to make live:");
    for (const p of chosenUnproven) {
      const details: string[] = [p.kind, p.componentId];
      if (p.expectedValue) details.push(`shown value: ${p.expectedValue}`);
      if (p.expectedColumns?.length) details.push(`columns: ${p.expectedColumns.join(", ")}`);
      if (p.expectedRows?.length) details.push(`${p.expectedRows.length} shown row${p.expectedRows.length === 1 ? "" : "s"}`);
      lines.push(`- ${p.label} (${details.join(" · ")})${p.reason ? ` — ${p.reason}` : ""}`);
    }
  } else if (chosenSnaps.length > 0) {
    lines.push("", "Parts to make live:");
    for (const p of chosenSnaps) {
      lines.push(`- ${p.label} (${p.kind} · ${p.componentId})`);
    }
  }

  if (kept?.sources.length) {
    lines.push("", "Tool answers from when this view was shown:");
    for (const s of kept.sources) {
      const argsStr = s.arguments && Object.keys(s.arguments).length ? JSON.stringify(s.arguments) : "{}";
      lines.push(`- ${s.server}.${s.tool}(${argsStr})${s.summary ? ` -> ${s.summary}` : ""}`);
    }
  }

  lines.push(
    "",
    "Use `helm_app_change` to add the right live source(s) and remove `snapshotAt` on the updated part(s). Helm will check that the live result matches what was shown — if it cannot be proven, say plainly \"could not prove it\".",
  );
  return lines.join("\n");
}

/** A blank, valid app: one empty Home page at revision 0. */
export function createBlankApp(input: { name: string; id?: AppId; homePageId?: PageId; description?: string; icon?: string }): AppDoc {
  const homePageId = input.homePageId ?? (newStudioId("page") as PageId);
  return {
    schemaVersion: APP_SCHEMA_VERSION,
    id: input.id ?? (newStudioId("app") as AppId),
    name: input.name.trim() || "Untitled App",
    ...(input.icon ? { icon: input.icon } : {}),
    ...(input.description ? { description: input.description } : {}),
    revision: 0,
    connections: {},
    homePageId,
    pages: { [homePageId]: { name: "Home", components: [] } },
    components: {},
    queries: {},
  };
}

// ---------------------------------------------------------------------------
// Single-parent placement map & page traversal
// ---------------------------------------------------------------------------

export type ComponentParent =
  | { kind: "page"; pageId: PageId }
  | { kind: "section"; pageId: PageId; containerId: ComponentId }
  | { kind: "dialog"; pageId: PageId; containerId: ComponentId }
  | { kind: "tab"; pageId: PageId; containerId: ComponentId; slotId: ItemId }
  | { kind: "column"; pageId: PageId; containerId: ComponentId; slotId: ItemId };

export type ComponentPlacement = { parent: ComponentParent; index: number };

/** Stable string key for a placement parent container (used in merge & cycle checks). */
export function parentKey(parent: ComponentParent): string {
  switch (parent.kind) {
    case "page": return `page:${parent.pageId}`;
    case "section": return `section:${parent.pageId}:${parent.containerId}`;
    case "dialog": return `dialog:${parent.pageId}:${parent.containerId}`;
    case "tab": return `tab:${parent.pageId}:${parent.containerId}:${parent.slotId}`;
    case "column": return `column:${parent.pageId}:${parent.containerId}:${parent.slotId}`;
  }
}

/**
 * Walk every page and container to build the single-parent placement map.
 * Cycle-safe: never recurses twice into the same component id.
 */
export function componentParentMap(doc: AppDoc): Map<ComponentId, ComponentPlacement> {
  const map = new Map<ComponentId, ComponentPlacement>();
  const walk = (pageId: PageId, containerId: ComponentId, c: StudioComponent) => {
    for (const slot of componentChildSlots(c)) {
      const parent: ComponentParent =
        c.type === "section" ? { kind: "section", pageId, containerId } :
        c.type === "dialog" ? { kind: "dialog", pageId, containerId } :
        c.type === "tabs" ? { kind: "tab", pageId, containerId, slotId: slot.slotId! } :
        { kind: "column", pageId, containerId, slotId: slot.slotId! };
      slot.children.forEach((childId, index) => {
        if (map.has(childId)) return;
        map.set(childId, { parent, index });
        const child = doc.components[childId];
        if (child && isContainerComponent(child)) walk(pageId, childId, child);
      });
    }
  };
  for (const [pageId, page] of Object.entries(doc.pages) as [PageId, StudioPage][]) {
    page.components.forEach((componentId, index) => {
      if (map.has(componentId)) return;
      map.set(componentId, { parent: { kind: "page", pageId }, index });
      const c = doc.components[componentId];
      if (c && isContainerComponent(c)) walk(pageId, componentId, c);
    });
  }
  return map;
}

/** Every component id on `pageId` (top-level and nested inside containers), DFS order, cycle-safe. */
export function pageAllComponentIds(doc: AppDoc, pageId: PageId): ComponentId[] {
  const page = doc.pages[pageId];
  if (!page) return [];
  const out: ComponentId[] = [];
  const seen = new Set<ComponentId>();
  const visit = (id: ComponentId) => {
    if (seen.has(id)) return;
    seen.add(id);
    out.push(id);
    const c = doc.components[id];
    if (c && isContainerComponent(c)) {
      for (const childId of componentDirectChildren(c)) visit(childId);
    }
  };
  for (const id of page.components) visit(id);
  return out;
}

// ---------------------------------------------------------------------------
// Stable inner ids, canonical form, and hashing
// ---------------------------------------------------------------------------

/** Return a copy of `doc` where every inner list item (columns, detail fields, filters, rowButtons, detail actions) has a stable id. */
export function ensureStableIds(doc: AppDoc): AppDoc {
  const next = structuredClone(doc);
  for (const [cid, c] of Object.entries(next.components)) {
    if (c.type === "table") {
      const seenCol = new Set<string>();
      c.columns.forEach((col, i) => {
        if (!col.id) {
          let n = 0;
          let id = deterministicItemId("col", `${cid}:col:${col.from ?? ""}:${col.field}:${i}`);
          while (seenCol.has(id)) id = deterministicItemId("col", `${cid}:col:${col.from ?? ""}:${col.field}:${i}:${++n}`);
          col.id = id;
        }
        seenCol.add(col.id);
      });
      if (c.rowButtons) {
        const seenBtn = new Set<string>();
        c.rowButtons.forEach((btn, i) => {
          if (!btn.id) {
            let n = 0;
            let id = deterministicItemId("btn", `${cid}:rowBtn:${btn.label}:${i}`);
            while (seenBtn.has(id)) id = deterministicItemId("btn", `${cid}:rowBtn:${btn.label}:${i}:${++n}`);
            btn.id = id;
          }
          seenBtn.add(btn.id);
        });
        if (c.batchAction && !c.batchAction.id) {
          let n = 0;
          let id = deterministicItemId("btn", `${cid}:batch:${c.batchAction.tool}`);
          while (seenBtn.has(id)) id = deterministicItemId("btn", `${cid}:batch:${c.batchAction.tool}:${++n}`);
          c.batchAction.id = id;
        }
      } else if (c.batchAction && !c.batchAction.id) {
        c.batchAction.id = deterministicItemId("btn", `${cid}:batch:${c.batchAction.tool}`);
      }
    } else if (c.type === "detail") {
      const seenFld = new Set<string>();
      c.fields.forEach((fld, i) => {
        if (!fld.id) {
          let n = 0;
          let id = deterministicItemId("fld", `${cid}:detailFld:${fld.field}:${i}`);
          while (seenFld.has(id)) id = deterministicItemId("fld", `${cid}:detailFld:${fld.field}:${i}:${++n}`);
          fld.id = id;
        }
        seenFld.add(fld.id);
      });
      if (c.actions) {
        const seenAct = new Set<string>();
        c.actions.forEach((act, i) => {
          if (!act.id) {
            let n = 0;
            let id = deterministicItemId("btn", `${cid}:detailAct:${act.tool}:${act.label}:${i}`);
            while (seenAct.has(id)) id = deterministicItemId("btn", `${cid}:detailAct:${act.tool}:${act.label}:${i}:${++n}`);
            act.id = id;
          }
          seenAct.add(act.id);
        });
      }
    } else if (c.type === "filters") {
      const seenFlt = new Set<string>();
      c.fields.forEach((flt, i) => {
        if (!flt.id) {
          let n = 0;
          let id = deterministicItemId("flt", `${cid}:flt:${flt.key}:${i}`);
          while (seenFlt.has(id)) id = deterministicItemId("flt", `${cid}:flt:${flt.key}:${i}:${++n}`);
          flt.id = id;
        }
        seenFlt.add(flt.id);
      });
    }
  }
  for (const [qid, q] of Object.entries(next.queries)) {
    if (q.kind === "list" || q.kind === "lookup" || q.kind === "aggregate") {
      if (q.filters) {
        const seenQ = new Set<string>();
        q.filters.forEach((f, i) => {
          if (!f.id) {
            let n = 0;
            let id = deterministicItemId("flt", `${qid}:qf:${f.field}:${f.op}:${i}`);
            while (seenQ.has(id)) id = deterministicItemId("flt", `${qid}:qf:${f.field}:${f.op}:${i}:${++n}`);
            f.id = id;
          }
          seenQ.add(f.id);
        });
      }
    }
  }
  return next;
}

/**
 * Anything a person can press in an AppDoc to trigger an action.
 */
export type AppPressableTarget =
  | { kind: "rowButton"; button: StudioRowButton }
  | { kind: "batch"; componentId: ComponentId; batchAction: StudioBatchAction }
  | { kind: "detailAction"; action: AppAction }
  | { kind: "form"; componentId: ComponentId }
  | { kind: "button"; componentId: ComponentId; component: Extract<StudioWidgetComponent, { kind: "button" }> }
  | { kind: "recordComment"; componentId: ComponentId }
  | { kind: "codeAction"; actionId: ActionId }
  | { kind: "action"; actionId: ActionId };

/**
 * Single canonical identity for anything that can be pressed in an AppDoc.
 * Always returns the saved id of the button or action — no prefixes, no indexes, no labels.
 * Shared by desktop, phone, and daemon so every press resolves to the exact same target.
 */
export function appActionId(target: AppPressableTarget): string | undefined {
  switch (target.kind) {
    case "rowButton":
      return target.button.id ?? target.button.action?.id;
    case "batch":
      return target.batchAction.id ?? target.componentId;
    case "detailAction":
      return target.action.id;
    case "form":
    case "recordComment":
      return target.componentId;
    case "button":
      return target.component.actionId ?? target.component.toolAction?.id ?? target.componentId;
    case "codeAction":
    case "action":
      return target.actionId;
  }
}

function sortRecord<T>(rec: Record<string, T> | undefined): Record<string, T> | undefined {
  if (!rec) return undefined;
  const out: Record<string, T> = {};
  for (const key of Object.keys(rec).sort()) {
    if (rec[key] !== undefined) out[key] = rec[key]!;
  }
  return out;
}

/**
 * Canonical form of an AppDoc: stable inner-list ids populated, all top-level maps sorted
 * by key, empty optional maps (`actions`, `definitions`) omitted, `connections` normalized.
 */
export function canonicalAppDoc(doc: AppDoc): AppDoc {
  const withIds = ensureStableIds(doc);
  const connections = sortRecord(withIds.connections ?? {}) ?? {};
  const pages = sortRecord(withIds.pages) as Record<PageId, StudioPage>;
  const components = sortRecord(withIds.components) as Record<ComponentId, StudioComponent>;
  const queries = sortRecord(withIds.queries) as Record<QueryId, StudioQuery>;
  const actions = withIds.actions && Object.keys(withIds.actions).length > 0 ? sortRecord(withIds.actions) : undefined;
  const definitions = withIds.definitions && Object.keys(withIds.definitions).length > 0 ? sortRecord(withIds.definitions) : undefined;
  const out: AppDoc = {
    schemaVersion: APP_SCHEMA_VERSION,
    id: withIds.id,
    name: withIds.name,
    ...(withIds.icon ? { icon: withIds.icon } : {}),
    ...(withIds.description !== undefined && withIds.description !== "" ? { description: withIds.description } : {}),
    revision: withIds.revision,
    connections,
    homePageId: withIds.homePageId,
    pages,
    components,
    queries,
    ...(actions ? { actions } : {}),
    ...(definitions ? { definitions } : {}),
    ...(withIds.keptFrom ? { keptFrom: withIds.keptFrom } : {}),
  };
  return JSON.parse(canonicalJson(out)) as AppDoc;
}

/** Compact canonical JSON string of `doc` (used for hashing and blob storage). */
export function canonicalAppJson(doc: AppDoc): string {
  return canonicalJson(canonicalAppDoc(doc));
}

/** Pretty 2-space canonical JSON string of `doc` (used for Git `app.json` and export; always strips local-only `keptFrom`). */
export function prettyAppJson(doc: AppDoc): string {
  return prettyCanonicalJson(prepareAppDocForSharing(doc, { frozenParts: "include" }));
}

/** SHA-256 hex digest of `canonicalAppJson(doc)`. */
export function hashAppDoc(doc: AppDoc): string {
  return sha256Hex(canonicalAppJson(doc));
}

/** SHA-256 hex digest ignoring local `revision` (semantic content equality). */
export function semanticHashAppDoc(doc: AppDoc): string {
  return sha256Hex(canonicalAppJson({ ...doc, revision: 0 }));
}

// ---------------------------------------------------------------------------
// Conversion from legacy Studio v1 documents (lossless)
// ---------------------------------------------------------------------------

const LegacyTextSchema = z.strictObject({ type: z.literal("text"), text: z.string().max(4000) });
const LegacyLinkSchema = z.strictObject({ type: z.literal("link"), label, link: StudioLinkSchema });
const LegacyImageWidgetSchema = z.strictObject({
  type: z.literal("widget"),
  kind: z.literal("image"),
  label,
  query: QueryIdSchema.optional(),
  valueField: StudioFieldPathSchema.optional(),
  src: z.string().max(2048).optional(),
  height: z.number().int().min(16).max(1000).optional(),
});

function humanizeSlot(slot: string): string {
  const words = slot.replace(/[-_]+/g, " ").trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : slot;
}

function firstLineLabel(text: string): string {
  const first = text.split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "Text";
  return first.slice(0, 80);
}

/** True when `raw` looks like a pre-A1 Studio document needing conversion (e.g. `text`/`link`/`image` or missing `connections`/inner ids). */
export function isLegacyStudioDoc(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== 1 || typeof r.id !== "string" || !r.components || typeof r.components !== "object") return false;
  if (!r.connections) return true;
  for (const c of Object.values(r.components as Record<string, unknown>)) {
    if (!c || typeof c !== "object") continue;
    const comp = c as Record<string, unknown>;
    if (comp.type === "text" || comp.type === "link") return true;
    if (comp.type === "widget" && comp.kind === "image") return true;
    if (comp.type === "table" && Array.isArray(comp.columns) && comp.columns.some((col: any) => !col?.id)) return true;
    if (comp.type === "detail" && Array.isArray(comp.fields) && comp.fields.some((f: any) => !f?.id)) return true;
    if (comp.type === "filters" && Array.isArray(comp.fields) && comp.fields.some((f: any) => !f?.id)) return true;
  }
  return false;
}

/**
 * Convert any pre-A1 Studio document (or already-current AppDoc) into a canonical,
 * schema-valid `AppDoc` without losing any pages, components, queries, definitions,
 * or links:
 * - `type: "text"` -> `widget` (`kind: "markdown"`)
 * - `type: "link"` -> `widget` (`kind: "button"`, `action: "link"`)
 * - `widget kind: "image"` -> `media` (`kind: "photo"`)
 * - populates `connections` from all referenced connection slots
 * - assigns deterministic stable ids to inner list items (`columns`, `detail.fields`, `filters`, `rowButtons`)
 */
export function fromLegacyStudioDoc(raw: unknown): AppDoc {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid Studio document: expected an object.");
  }
  const input = structuredClone(raw) as Record<string, unknown>;
  const rawComponents = (input.components ?? {}) as Record<string, unknown>;
  const nextComponents: Record<string, unknown> = {};

  for (const [cid, comp] of Object.entries(rawComponents)) {
    const asText = LegacyTextSchema.safeParse(comp);
    if (asText.success) {
      nextComponents[cid] = {
        type: "widget",
        kind: "markdown",
        label: firstLineLabel(asText.data.text),
        text: asText.data.text,
      };
      continue;
    }
    const asLink = LegacyLinkSchema.safeParse(comp);
    if (asLink.success) {
      nextComponents[cid] = {
        type: "widget",
        kind: "button",
        label: asLink.data.label,
        action: "link",
        link: asLink.data.link,
      };
      continue;
    }
    const asImage = LegacyImageWidgetSchema.safeParse(comp);
    if (asImage.success) {
      const { label: lbl, query: q, valueField: vf, src, height } = asImage.data;
      nextComponents[cid] = {
        type: "media",
        kind: "photo",
        label: lbl,
        ...(q ? { query: q } : {}),
        ...(vf ? { valueField: vf } : {}),
        ...(src && studioImageSource(src) ? { src } : {}),
        ...(height !== undefined ? { height } : {}),
      };
      continue;
    }
    nextComponents[cid] = comp;
  }

  // Collect referenced connection slots that are not yet declared in `connections`.
  const connections: Record<string, AppConnectionSlot> =
    input.connections && typeof input.connections === "object" && !Array.isArray(input.connections)
      ? { ...(input.connections as Record<string, AppConnectionSlot>) }
      : {};
  const addSlot = (slot: unknown) => {
    if (typeof slot !== "string" || !StudioConnectionIdSchema.safeParse(slot).success) return;
    if (!connections[slot]) {
      connections[slot] = { name: humanizeSlot(slot), template: slot, why: `Connects ${humanizeSlot(slot)} data and actions.` };
    }
  };
  for (const q of Object.values((input.queries ?? {}) as Record<string, Record<string, unknown>>)) {
    if (q && typeof q === "object") addSlot(q.connection);
  }
  for (const c of Object.values(nextComponents as Record<string, Record<string, unknown>>)) {
    if (!c || typeof c !== "object") continue;
    if (c.type === "table") {
      const batch = c.batchAction as Record<string, unknown> | undefined;
      if (batch) addSlot(batch.connection);
      if (Array.isArray(c.rowButtons)) {
        for (const b of c.rowButtons as Record<string, unknown>[]) {
          const act = b?.action as Record<string, unknown> | undefined;
          if (act) addSlot(act.connection);
        }
      }
    }
    if (c.type === "detail" && Array.isArray(c.actions)) {
      for (const act of c.actions as Record<string, unknown>[]) addSlot(act?.connection);
    }
    if (c.type === "form") {
      addSlot(c.connection);
      if (Array.isArray(c.fields)) {
        for (const f of c.fields as Record<string, unknown>[]) {
          const lookup = f?.lookup as Record<string, unknown> | undefined;
          if (lookup) addSlot(lookup.connection);
        }
      }
    }
    if (c.type === "recordHistory" || c.type === "recordComments") addSlot(c.connection);
    if (c.type === "widget" && c.kind === "button" && c.toolAction && typeof c.toolAction === "object") {
      addSlot((c.toolAction as Record<string, unknown>).connection);
    }
  }
  for (const act of Object.values((input.actions ?? {}) as Record<string, Record<string, unknown>>)) {
    if (act && typeof act === "object") addSlot(act.connection);
  }

  const parsed = AppDocSchema.parse({
    ...input,
    connections,
    components: nextComponents,
  });
  return canonicalAppDoc(parsed);
}

// ---------------------------------------------------------------------------
// Duplication (always mints fresh ids for part/page, nested children, and inner lists)
// ---------------------------------------------------------------------------

function remapStrings<T>(value: T, map: ReadonlyMap<string, string>): T {
  if (typeof value === "string") return (map.get(value) ?? value) as T;
  if (Array.isArray(value)) return value.map((v) => remapStrings(v, map)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[map.get(k) ?? k] = remapStrings(v, map);
    }
    return out as T;
  }
  return value;
}

function mintInnerIds(c: StudioComponent, now?: number): StudioComponent {
  const copy = structuredClone(c);
  if (copy.type === "table") {
    for (const col of copy.columns) col.id = newStudioId("item", now) as ItemId;
    if (copy.rowButtons) for (const b of copy.rowButtons) b.id = newStudioId("item", now) as ItemId;
    if (copy.batchAction) copy.batchAction.id = newStudioId("item", now) as ItemId;
  } else if (copy.type === "detail") {
    for (const f of copy.fields) f.id = newStudioId("item", now) as ItemId;
    if (copy.actions) for (const a of copy.actions) a.id = newStudioId("item", now) as ItemId;
  } else if (copy.type === "filters") {
    for (const f of copy.fields) f.id = newStudioId("item", now) as ItemId;
  } else if (copy.type === "tabs") {
    for (const t of copy.tabs) t.id = newStudioId("item", now) as ItemId;
  } else if (copy.type === "columns") {
    for (const col of copy.columns) col.id = newStudioId("item", now) as ItemId;
  } else if (copy.type === "form") {
    for (const f of copy.fields) f.id = newStudioId("item", now) as ItemId;
  }
  return copy;
}

/**
 * Duplicate a component (and if it is a container, every nested child recursively),
 * minting fresh ids for every component, inner list item, and table-owned list/join queries.
 */
export function duplicateComponentTree(
  doc: AppDoc,
  componentId: ComponentId,
  opts: { now?: number } = {},
): { rootId: ComponentId; components: Record<ComponentId, StudioComponent>; queries: Record<QueryId, StudioQuery> } {
  const root = doc.components[componentId];
  if (!root) throw new Error(`Component ${componentId} does not exist.`);
  const subtreeIds: ComponentId[] = [];
  const seen = new Set<ComponentId>();
  const collect = (id: ComponentId) => {
    if (seen.has(id) || !doc.components[id]) return;
    seen.add(id);
    subtreeIds.push(id);
    const c = doc.components[id]!;
    if (isContainerComponent(c)) for (const child of componentDirectChildren(c)) collect(child);
  };
  collect(componentId);

  const idMap = new Map<string, string>();
  for (const oldId of subtreeIds) idMap.set(oldId, newStudioId("component", opts.now));

  // Tables own their list query (1:1); duplicate those list queries and their joins.
  const queries: Record<QueryId, StudioQuery> = {};
  for (const oldId of subtreeIds) {
    const c = doc.components[oldId]!;
    if (c.type === "table" && c.query) {
      const q = doc.queries[c.query];
      if (q?.kind === "list" && !idMap.has(c.query)) {
        const newQ = newStudioId("query", opts.now) as QueryId;
        idMap.set(c.query, newQ);
        queries[newQ] = structuredClone(q);
      }
      for (const col of c.columns) {
        if (col.from && doc.queries[col.from] && !idMap.has(col.from)) {
          const newJoin = newStudioId("query", opts.now) as QueryId;
          idMap.set(col.from, newJoin);
          queries[newJoin] = structuredClone(doc.queries[col.from]!);
        }
      }
    }
  }
  for (const [qid, q] of Object.entries(queries) as [QueryId, StudioQuery][]) {
    queries[qid] = remapStrings(q, idMap);
  }
  const components: Record<ComponentId, StudioComponent> = {};
  for (const oldId of subtreeIds) {
    const newId = idMap.get(oldId)! as ComponentId;
    const remapped = remapStrings(structuredClone(doc.components[oldId]!), idMap);
    components[newId] = mintInnerIds(remapped, opts.now);
  }
  return { rootId: idMap.get(componentId)! as ComponentId, components, queries };
}

/**
 * Duplicate a whole page, minting fresh ids for the page, every component (including
 * nested children), every inner list item, and every query on that page.
 */
export function duplicatePageTree(
  doc: AppDoc,
  pageId: PageId,
  opts: { name?: string; now?: number } = {},
): { pageId: PageId; page: StudioPage; components: Record<ComponentId, StudioComponent>; queries: Record<QueryId, StudioQuery> } {
  const srcPage = doc.pages[pageId];
  if (!srcPage) throw new Error(`Page ${pageId} does not exist.`);
  const newPageId = newStudioId("page", opts.now) as PageId;
  const idMap = new Map<string, string>([[pageId, newPageId]]);

  const compIds = pageAllComponentIds(doc, pageId);
  for (const oldId of compIds) idMap.set(oldId, newStudioId("component", opts.now));
  const pageQueries = (Object.entries(doc.queries) as [QueryId, StudioQuery][]).filter(([, q]) => q.pageId === pageId);
  for (const [oldQ] of pageQueries) idMap.set(oldQ, newStudioId("query", opts.now));

  const page = remapStrings(structuredClone(srcPage), idMap);
  page.name = (opts.name ?? `${srcPage.name} (copy)`).trim().slice(0, 80);

  const components: Record<ComponentId, StudioComponent> = {};
  for (const oldId of compIds) {
    const newId = idMap.get(oldId)! as ComponentId;
    components[newId] = mintInnerIds(remapStrings(structuredClone(doc.components[oldId]!), idMap), opts.now);
  }
  const queries: Record<QueryId, StudioQuery> = {};
  for (const [oldQ, q] of pageQueries) {
    const newQ = idMap.get(oldQ)! as QueryId;
    queries[newQ] = remapStrings(structuredClone(q), idMap);
  }
  return { pageId: newPageId, page, components, queries };
}

// ---------------------------------------------------------------------------
// Connection metadata (explicit discovery; never rows)
// ---------------------------------------------------------------------------

export const StudioResourceMetaSchema = z.object({
  stripeListTool: z.enum(STUDIO_STRIPE_LIST_TOOLS).optional(),
  resource: z.string().min(1),
  columns: z.array(z.object({ name: z.string().min(1), type: z.string().default("") })),
  enums: z.record(z.string(), z.array(z.string())).optional(),
  includes: z.array(z.object({ name: z.string().min(1), resource: z.string().min(1) })).default([]),
  scopes: z.array(z.string()).default([]),
  extraFields: z.array(z.string()).default([]),
});
export type StudioResourceMeta = z.output<typeof StudioResourceMetaSchema>;

export const StudioToolMetaSchema = z.object({
  name: z.string().min(1),
  inputSchemaHash: z.string().optional(),
  arrayMaxItems: z.record(z.string(), z.number().int().positive()).optional(),
  readOnlyHint: z.boolean().optional(),
  destructiveHint: z.boolean().optional(),
  idempotentHint: z.boolean().optional(),
  undoableHint: z.boolean().optional(),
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

export const StudioIssueSeveritySchema = z.enum(["error", "blocker", "warning"]);
export type StudioIssueSeverity = z.infer<typeof StudioIssueSeveritySchema>;

export const StudioIssueSchema = z.object({
  severity: StudioIssueSeveritySchema,
  code: z.string().min(1),
  message: z.string(),
  path: z.string(),
  pageId: PageIdSchema.optional(),
  componentId: ComponentIdSchema.optional(),
  queryId: QueryIdSchema.optional(),
});
export type StudioIssue = z.infer<typeof StudioIssueSchema>;
