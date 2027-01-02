import {
  type DefinitionId,
  type ItemId,
  type PageId,
  type QueryId,
  type StudioComponent,
  type StudioComponentType,
  type StudioDefinition,
  type StudioWidgetComponent,
  type StudioWidgetKind,
  newStudioId,
} from "./apps";

/** One registry for the Insert palette, default configs, validation and model examples. */
export type StudioCatalogType = Exclude<StudioComponentType, "widget"> | StudioWidgetKind;
export type StudioCatalogEntry = {
  type: StudioCatalogType;
  label: string;
  group: "Data" | "Inputs" | "Choices" | "Content" | "Navigation" | "Charts" | "Layout" | "Custom";
  description: string;
  defaults: StudioComponent;
  /** Row-field bindings, in editor order. Custom instances use their definition's props. */
  bindings: readonly string[];
};

const fields = ["labelField", "valueField"];
const categories = [...fields, "categoryField"];
const scalar = ["valueField"];
const options = [{ label: "First", value: "first" }, { label: "Second", value: "second" }];
const catalog = {
  table: entry("Table", "Data", "Sortable records, joins, row buttons and confirmed batch actions", { type: "table", columns: [] }),
  filters: entry("Filters", "Inputs", "A group of named query inputs", { type: "filters", fields: [] }),
  detail: entry("Record detail", "Data", "Fields and actions of one record", { type: "detail", fields: [] }),
  form: entry("Form", "Inputs", "Submit fields to a tool with validation and confirmation", {
    type: "form", title: "New record", connection: "default", tool: "create_record", fields: [],
  }),
  section: entry("Section", "Layout", "Group parts under a titled or collapsible section", { type: "section", title: "Section", children: [] }),
  tabs: entry("Tabs", "Layout", "Organize parts into tabbed panels", {
    type: "tabs", tabs: [{ id: "tab_default01" as ItemId, label: "Overview", children: [] }],
  }),
  columns: entry("Columns", "Layout", "Arrange parts side by side in columns", {
    type: "columns",
    columns: [
      { id: "col_left0001" as ItemId, span: 6, children: [] },
      { id: "col_right001" as ItemId, span: 6, children: [] },
    ],
  }),
  dialog: entry("Dialog", "Layout", "Open nested parts in a modal dialog", {
    type: "dialog", title: "Details", triggerLabel: "Open", children: [],
  }),
  code: entry("Code", "Custom", "Sandboxed HTML/JS view with read-only data in and declared actions out", {
    type: "code", title: "Custom view", html: "<div></div>", fallback: "Custom view unavailable.",
  }),
  blocks: entry("Scripted blocks", "Custom", "Live structured blocks rendered by a read-only script source", {
    type: "blocks", title: "Live page", query: "qry_example" as QueryId,
  }),
  recordHistory: entry("Record history", "Data", "Audit log of changes to a record", {
    type: "recordHistory", label: "History", connection: "default", resource: "records",
  }),
  recordComments: entry("Record comments", "Data", "Comments thread attached to a record", {
    type: "recordComments", label: "Comments", connection: "default", resource: "records", allowAdd: true,
  }),
  media: entry("File or photo", "Content", "Display a photo or downloadable file from a URL or record field", {
    type: "media", kind: "photo", label: "Photo", height: 180,
  }, ["valueField", "altField"]),
  switch: control("Switch", "Toggle a setting on or off", { kind: "switch" }),
  checkbox: control("Checkbox", "Check a yes or no condition", { kind: "checkbox" }),
  textInput: control("Text input", "Enter one line of text", { kind: "textInput", placeholder: "Enter text" }),
  search: control("Search", "Find records by text", { kind: "search", placeholder: "Search…" }),
  textarea: control("Text area", "Enter multiple lines", { kind: "textarea" }),
  email: control("Email", "Enter an email address", { kind: "email" }),
  color: control("Color picker", "Choose a hex color", { kind: "color" }),
  number: control("Number", "Enter a numeric value", { kind: "number" }),
  slider: control("Slider", "Choose a number within a range", { kind: "slider", min: 0, max: 100, step: 1 }),
  rating: control("Rating", "Choose a star rating", { kind: "rating", max: 5 }),
  date: control("Date", "Pick a calendar day", { kind: "date" }),
  time: control("Time", "Pick a time of day", { kind: "time" }),
  dateTime: control("Date and time", "Pick a local date and time", { kind: "dateTime" }),
  dateRange: control("Date range", "Filter between two dates", { kind: "dateRange" }),
  select: choice("Select", "Choose one option from a dropdown", "select"),
  multiselect: choice("Multiselect", "Select several values for an in filter", "multiselect"),
  radio: choice("Radio group", "Choose one visible option", "radio"),
  segmented: choice("Segmented control", "Switch between a few options", "segmented"),
  button: widget("Button", "Navigation", "Run an action, refresh data, reset filters or follow a link", { kind: "button", action: "refresh", tone: "accent" }),
  heading: widget("Heading", "Content", "A section title", { kind: "heading", text: "Section title" }, scalar),
  markdown: widget("Markdown", "Content", "Formatted text without scripts or HTML", { kind: "markdown", text: "**Important** details" }, scalar),
  badge: widget("Badge", "Content", "A compact status label", { kind: "badge", text: "Active", tone: "success" }, scalar),
  alert: widget("Alert", "Content", "Highlight a message", { kind: "alert", text: "Add a message", tone: "accent" }, scalar),
  divider: widget("Divider", "Layout", "Separate sections with a rule", { kind: "divider" }),
  spacer: widget("Spacer", "Layout", "Add vertical space", { kind: "spacer", height: 24 }),
  progress: widget("Progress", "Data", "Track a numeric value toward a goal", { kind: "progress", value: 0, max: 100 }, scalar),
  stat: widget("Statistic", "Data", "A key number with an optional unit", { kind: "stat", value: 0 }, scalar),
  list: widget("List", "Data", "Browse rows with labels and details", { kind: "list" }, categories),
  cards: widget("Cards", "Data", "A grid of linked record summaries", { kind: "cards" }, categories),
  kanban: widget("Kanban board", "Data", "Group record cards by status", { kind: "kanban" }, categories),
  barChart: widget("Bar chart", "Charts", "Compare values across categories", { kind: "barChart" }, fields),
  lineChart: widget("Line chart", "Charts", "Plot an ordered series", { kind: "lineChart" }, fields),
  areaChart: widget("Area chart", "Charts", "Show magnitude over time", { kind: "areaChart" }, fields),
  pieChart: widget("Pie chart", "Charts", "Break down a total by label", { kind: "pieChart" }, fields),
  donutChart: widget("Donut chart", "Charts", "Show shares of a total in a ring", { kind: "donutChart" }, fields),
  map: widget("Map", "Data", "Plot locations, style pins by category and show directions", { kind: "map", height: 360, route: "none" },
    ["latField", "lngField", "labelField", "categoryField"]),
  calendar: widget("Event calendar", "Data", "Place records on a month grid by date", { kind: "calendar" }, categories),
  timeline: widget("Activity timeline", "Data", "Show records as a dated feed, newest first", { kind: "timeline" }, categories),
  recordTabs: widget("Record tabs", "Data", "Browse one record per tab with its fields", { kind: "recordTabs" }, categories),
  accordion: widget("Accordion", "Data", "Expand records one section at a time", { kind: "accordion" }, categories),
  tagList: widget("Tag list", "Data", "Distinct labels as tags with counts", { kind: "tagList" }, categories),
  jsonExplorer: widget("JSON explorer", "Data", "Inspect one JSON field as a collapsible tree", { kind: "jsonExplorer" }, categories),
  codeViewer: widget("Code viewer", "Data", "Show one text field verbatim with line numbers", { kind: "codeViewer" }, categories),
  custom: entry("Custom component", "Custom", "Compose and reuse a layout with typed properties",
    { type: "custom", definitionId: "def_example" }),
} satisfies Record<StudioCatalogType, Omit<StudioCatalogEntry, "type">>;

function entry(label: string, group: StudioCatalogEntry["group"], description: string, defaults: StudioComponent, bindings: readonly string[] = []) {
  return { label, group, description, defaults, bindings };
}

type WidgetDefaults<T = StudioWidgetComponent> = T extends StudioWidgetComponent ? Omit<T, "type" | "label"> : never;

function widget(label: string, group: StudioCatalogEntry["group"], description: string, config: WidgetDefaults, bindings?: readonly string[]) {
  return entry(label, group, description, { ...config, type: "widget", label }, bindings);
}

function control(label: string, description: string, config: WidgetDefaults) {
  return widget(label, "Inputs", description, config);
}

function choice(label: string, description: string, kind: "select" | "multiselect" | "radio" | "segmented") {
  return widget(label, "Choices", description, { kind, options }, fields);
}

export const STUDIO_COMPONENT_CATALOG: readonly StudioCatalogEntry[] =
  (Object.keys(catalog) as StudioCatalogType[]).map((type) => ({ type, ...catalog[type] }));

export const studioCatalogType = (c: StudioComponent): StudioCatalogType => c.type === "widget" ? c.kind : c.type;

export function createStudioDefinition(name = "Custom component"): StudioDefinition {
  return {
    name, layout: "stack",
    props: { title: { type: "text", default: "Summary" }, amount: { type: "number", default: 0 } },
    parts: [{ kind: "heading", prop: "title" }, { kind: "stat", label: "Total", prop: "amount" }],
  };
}

/** Give each caller a fresh object, including options, links, container slots and arrays. */
export function createStudioComponent(type: StudioCatalogType, pageId: PageId, definitionId?: DefinitionId): StudioComponent {
  const c = structuredClone(catalog[type].defaults);
  if (c.type === "tabs") {
    c.tabs = c.tabs.map((t) => ({ ...t, id: newStudioId("item") as ItemId }));
  }
  if (c.type === "columns") {
    c.columns = c.columns.map((col) => ({ ...col, id: newStudioId("item") as ItemId }));
  }
  if (c.type === "widget" && c.kind === "button" && c.action === "link") {
    c.link = { kind: "page", pageId };
  }
  if (c.type === "custom") {
    if (!definitionId) throw new Error("Choose or create a definition for the custom component.");
    c.definitionId = definitionId;
  }
  return c;
}

export function studioInputKeys(c: StudioComponent): string[] {
  if (c.type === "filters") return c.fields.map((f) => f.key);
  if (c.type !== "widget") return [];
  const group = catalog[c.kind].group;
  if (group !== "Inputs" && group !== "Choices") return [];
  return c.kind === "dateRange" ? ["start", "end"] : ["value"];
}

/** All field bindings on a widget, media or custom instance, with document-relative keys. */
export function studioFieldBindings(c: StudioComponent): [string, string][] {
  if (c.type === "custom") return Object.entries(c.fields ?? {}).map(([key, field]) => [`fields.${key}`, field]);
  if (c.type === "media") {
    const out: [string, string][] = [];
    if (c.valueField) out.push(["valueField", c.valueField]);
    if (c.altField) out.push(["altField", c.altField]);
    return out;
  }
  if (c.type !== "widget") return [];
  const names = catalog[c.kind].bindings;
  return Object.entries(c).filter((pair): pair is [string, string] => names.includes(pair[0]) && typeof pair[1] === "string");
}

/** Keep examples synchronized with Insert. The assistant still submits strict typed ops. */
export function studioCatalogPrompt(): string {
  const widgets = STUDIO_COMPONENT_CATALOG.filter((e) => e.defaults.type === "widget");
  return [
    'Parts include table, detail, filters, form, section, tabs, columns, dialog, code, blocks, recordHistory, recordComments, media, custom, and {type:"widget",kind,label,...} objects.',
    ...widgets.map(({ defaults, bindings }) => JSON.stringify(defaults) + (bindings.length ? " + query and " + bindings.join(", ") : "")),
    'Containers (section, tabs, columns, dialog) hold child component ids; every part has at most one parent and containers never form cycles.',
    'Bindings read a same-page list, get, tool, or script source. Charts need labelField and numeric valueField. List/cards need labelField, kanban also categoryField. Media src must be HTTPS.',
    'A source filter or arg may read {input:componentId,key:"value"} on a standalone control. dateRange uses start/end, multiselect uses op in. Choices use options or labelField/valueField of a different query. Tone is neutral, accent, success, warning or danger.',
    'Button action is refresh, reset, link (with link), or tool (with toolAction or actionId). Code parts only read same-page sources and invoke declared app actions.',
    'Map: pins:[{lat,lng,label,category?,color?,icon?}] and/or query with latField,lngField. styles:[{category,color,icon?}], color #rrggbb, icon pin/dot/star/home/flag/truck/store/person.',
    'Reusable custom layout: upsertDefinition with definitionId def_... and definition like ' + JSON.stringify(createStudioDefinition()) + '.',
  ].join("\n");
}
