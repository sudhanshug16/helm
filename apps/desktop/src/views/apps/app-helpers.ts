import {
  type AppDoc,
  type AppId,
  type AppSourceErrorKind,
  type AppSummary,
  type ComponentId,
  type Conflict,
  type PageId,
  type SetupItemKind,
  type StudioCatalogType,
  type StudioComponent,
  type StudioLink,
  type ThreadId,
  STUDIO_COMPONENT_CATALOG,
  changes,
  componentLinks,
  deterministicId,
  localLinkTarget,
  merge,
  pageAllComponentIds,
  words,
} from "@helm/protocol";
import { HelmRpcError, PodUnreachableError } from "../../lib/helm-client";

/** Deterministic chat thread id for one page of one app, shared across windows and devices. */
export function appPageThreadId(appId: AppId, pageId: PageId): ThreadId {
  return deterministicId("thread", `app:${appId}:page:${pageId}`);
}

/** Friendly short relative time ("just now", "4 min ago", "2 h ago", "Jan 2"). */
export function formatRelativeTime(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "never";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "recently";
  const diff = Math.max(0, now - ts);
  if (diff < 45_000) return "just now";
  if (diff < 3_600_000) return `${Math.max(1, Math.floor(diff / 60_000))} min ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} h ago`;
  return new Date(ts).toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

/** Clock time for offline stamps ("9:41 AM"). */
export function formatClockTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  return new Date(ts).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
}

/** Derive a concise app name from a plain-English request like "a page with today's late orders and a button to message the driver". */
export function deriveAppName(prompt: string): string {
  const cleaned = prompt
    .trim()
    .replace(/^(?:please\s+)?(?:make|build|create|show|give\s+me)\s+(?:me\s+)?/i, "")
    .replace(/^(?:an?\s+)?(?:app|page|screen|view|dashboard)\s+(?:with|for|showing|to|that\s+shows|of)\s+/i, "")
    .replace(/[.!?]+$/, "")
    .trim();
  const base = (cleaned || prompt.trim() || "Untitled app").split(/\s+and\s+(?:a\s+button|let\s+me)/i)[0]?.trim() || cleaned || "Untitled app";
  const capped = base.charAt(0).toUpperCase() + base.slice(1);
  return capped.length <= 48 ? capped : `${capped.slice(0, 47).trimEnd()}…`;
}

/** Plain-English title for any part on a page. */
export function partLabel(component: StudioComponent): string {
  switch (component.type) {
    case "table": return component.title || "Table";
    case "detail": return "Record details";
    case "filters": return component.fields.length ? `Filters (${component.fields.map((f) => f.label).slice(0, 3).join(", ")})` : "Filters";
    case "form": return component.title || "Form";
    case "section": return component.title || "Section";
    case "tabs": return component.label || `Tabs (${component.tabs.map((t) => t.label).slice(0, 3).join(", ")})`;
    case "columns": return `Columns (${component.columns.length})`;
    case "dialog": return component.title || "Dialog";
    case "code": return component.title || "Custom view";
    case "recordHistory": return component.label || "Activity";
    case "recordComments": return component.label || "Comments";
    case "media": return component.label || (component.kind === "photo" ? "Photo" : "File");
    case "custom": return "Custom block";
    case "widget": return component.label || component.kind;
  }
}

/** Short plain-English kind tag for a part (no technical jargon). */
export function partKindLabel(component: StudioComponent): string {
  switch (component.type) {
    case "table": return "Table";
    case "detail": return "Details";
    case "filters": return "Filters";
    case "form": return "Form";
    case "section": return "Section";
    case "tabs": return "Tabs";
    case "columns": return "Columns";
    case "dialog": return "Popup";
    case "code": return "Custom view";
    case "recordHistory": return "History";
    case "recordComments": return "Comments";
    case "media": return component.kind === "photo" ? "Photo" : "File";
    case "custom": return "Block";
    case "widget":
      switch (component.kind) {
        case "stat": return "Number";
        case "button": return "Button";
        case "heading": return "Heading";
        case "markdown": return "Text";
        case "alert": return "Note";
        case "badge": return "Tag";
        case "barChart": case "lineChart": case "areaChart": case "pieChart": case "donutChart": return "Chart";
        case "map": return "Map";
        case "cards": return "Cards";
        case "kanban": return "Board";
        case "list": return "List";
        default: return "Control";
      }
  }
}

/** Build the `<helm_app_context>` tag parsed by `@helm/protocol`'s `chat-view.ts`. */
export function buildAppContextBlock(input: {
  doc: AppDoc;
  pageId: PageId;
  componentId?: ComponentId;
}): string {
  const page = input.doc.pages[input.pageId];
  const comp = input.componentId ? input.doc.components[input.componentId] : undefined;
  const label = comp
    ? `${partLabel(comp)} on ${page?.name ?? "page"}`
    : `${input.doc.name} · ${page?.name ?? "Home"}`;
  const detailParts = [
    `App: ${input.doc.name} (${input.doc.id})`,
    `Page: ${page?.name ?? input.pageId} (${input.pageId})`,
  ];
  if (comp && input.componentId) {
    detailParts.push(`Selected part: ${partLabel(comp)} (${partKindLabel(comp)}, ${input.componentId})`);
  }
  const payload = {
    label,
    detail: detailParts.join("\n"),
    appId: input.doc.id,
    pageId: input.pageId,
    ...(input.componentId ? { componentId: input.componentId } : {}),
  };
  return `<helm_app_context>${JSON.stringify(payload)}</helm_app_context>`;
}

/** Tailored one-click chat suggestions that fit the selected part (or the whole page). */
export function suggestionsForPart(doc: AppDoc, pageId: PageId, componentId?: ComponentId): string[] {
  const comp = componentId ? doc.components[componentId] : undefined;
  if (!comp) {
    const page = doc.pages[pageId];
    if (!page || page.components.length === 0) {
      return [
        "Show today's late orders with a button to message the driver",
        "Add a summary strip with key numbers",
        "Add a form to create a new record",
      ];
    }
    return [
      "Add a search and filter bar at the top",
      "Add a summary number for today",
      "Add a new page for details",
    ];
  }
  switch (comp.type) {
    case "table":
      return [
        "Add a column for the phone number",
        "Add a button on each row",
        "Add a filter for priority",
      ];
    case "filters":
      return [
        "Add a status filter",
        "Add a date filter",
        "Simplify these filters",
      ];
    case "detail":
      return [
        "Add a button to update status",
        "Show the customer phone and notes",
        "Add comments underneath",
      ];
    case "form":
      return [
        "Add an optional note field",
        "Ask to confirm before sending",
        "Return to the list after saving",
      ];
    case "tabs":
      return [
        "Add a new tab",
        "Rename these tabs",
        "Move this part into a tab",
      ];
    case "code":
      return [
        "Make this easier to scan on a phone",
        "Match the rest of the page",
        "Add a button for the main action",
      ];
    case "widget":
      if (comp.kind === "button") {
        return ["Change what this button does", "Ask before sending", "Change the button text"];
      }
      if (comp.kind === "stat") {
        return ["Compare with yesterday", "Change what this counts", "Put two numbers side by side"];
      }
      return ["Change the text", "Move this up", "Remove this part"];
    default:
      return ["Make this clearer", "Add another part inside", "Remove this part"];
  }
}

/** Curated everyday parts shown first in the inline `+` menu (keeps 50 developer widgets out of sight). */
export interface QuickPartOption {
  type: StudioCatalogType;
  label: string;
  hint: string;
}

export const QUICK_PARTS: readonly QuickPartOption[] = [
  { type: "table", label: "Table", hint: "Rows with sorting and buttons" },
  { type: "filters", label: "Filter bar", hint: "Search and filter the page" },
  { type: "form", label: "Form", hint: "Fill in details and send" },
  { type: "button", label: "Button", hint: "Run an action or open a page" },
  { type: "stat", label: "Key number", hint: "One big number at a glance" },
  { type: "detail", label: "Details card", hint: "Fields and actions for one item" },
  { type: "heading", label: "Heading", hint: "A title for a section" },
  { type: "section", label: "Section", hint: "Group parts together" },
  { type: "tabs", label: "Tabs", hint: "Switch between views" },
  { type: "columns", label: "Side by side", hint: "Put parts in two columns" },
  { type: "media", label: "Photo or file", hint: "Show an image or download" },
  { type: "map", label: "Map", hint: "Show locations and routes" },
];

/** Search across the full catalog when the user types in the `+` box. */
export function searchParts(query: string): QuickPartOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...QUICK_PARTS];
  const seen = new Set<StudioCatalogType>();
  const out: QuickPartOption[] = [];
  for (const item of QUICK_PARTS) {
    if (item.label.toLowerCase().includes(q) || item.hint.toLowerCase().includes(q)) {
      seen.add(item.type);
      out.push(item);
    }
  }
  for (const entry of STUDIO_COMPONENT_CATALOG) {
    if (seen.has(entry.type) || entry.type === "custom") continue;
    if (entry.label.toLowerCase().includes(q) || entry.description.toLowerCase().includes(q) || entry.group.toLowerCase().includes(q)) {
      seen.add(entry.type);
      out.push({ type: entry.type, label: entry.label, hint: entry.description });
    }
  }
  return out.slice(0, 14);
}

/**
 * Pages to show in the app's own menu: Home first, then every page without required params
 * OR any page that nothing else links to (so every page can always be reached).
 */
export function menuPages(doc: AppDoc): { id: PageId; name: string; isHome: boolean; unlinked: boolean }[] {
  const linked = new Set<PageId>([doc.homePageId]);
  for (const pageId of Object.keys(doc.pages) as PageId[]) {
    for (const cid of pageAllComponentIds(doc, pageId)) {
      const comp = doc.components[cid];
      if (!comp) continue;
      for (const { link } of componentLinks(comp)) {
        const target = localLinkTarget(doc, link);
        if (target) linked.add(target);
      }
    }
  }
  for (const act of Object.values(doc.actions ?? {})) {
    if (act.after?.goTo) {
      const target = localLinkTarget(doc, act.after.goTo);
      if (target) linked.add(target);
    }
  }
  const ids = Object.keys(doc.pages) as PageId[];
  const ordered = [doc.homePageId, ...ids.filter((id) => id !== doc.homePageId)];
  return ordered
    .filter((id) => {
      const page = doc.pages[id];
      if (!page) return false;
      const needsParam = Object.values(page.params ?? {}).some((p) => p.required);
      // Show top-level pages without required params AND any page nothing links to.
      return id === doc.homePageId || !needsParam || !linked.has(id);
    })
    .map((id) => ({
      id,
      name: doc.pages[id]!.name,
      isHome: id === doc.homePageId,
      unlinked: id !== doc.homePageId && !linked.has(id),
    }));
}

/** Plain-English summary of what an app reads and what it can change (for ShareSheet). */
export function summarizeAppAccess(doc: AppDoc): { reads: string[]; writes: string[] } {
  const connName = (slot: string) => doc.connections?.[slot]?.name ?? slot.replace(/[-_]+/g, " ");
  const readSet = new Set<string>();
  const writeSet = new Set<string>();

  for (const q of Object.values(doc.queries)) {
    if (q.kind === "list" || q.kind === "lookup" || q.kind === "get") {
      readSet.add(`Reads ${q.resource.replace(/[_-]+/g, " ")} from ${connName(q.connection)}`);
    } else if (q.kind === "aggregate") {
      readSet.add(`Reads counts of ${q.resource.replace(/[_-]+/g, " ")} from ${connName(q.connection)}`);
    } else if (q.kind === "tool") {
      const resArg = q.args?.resource && typeof q.args.resource === "object" && "const" in q.args.resource && typeof q.args.resource.const === "string"
        ? q.args.resource.const.replace(/[_-]+/g, " ")
        : undefined;
      if (q.tool === "records_aggregate") {
        readSet.add(resArg ? `Reads counts of ${resArg} from ${connName(q.connection)}` : `Reads summary counts from ${connName(q.connection)}`);
      } else if (q.tool === "records_query" || q.tool === "records_list" || q.tool === "records_get") {
        readSet.add(resArg ? `Reads ${resArg} from ${connName(q.connection)}` : `Reads records from ${connName(q.connection)}`);
      } else {
        readSet.add(`Reads ${q.tool.replace(/[_-]+/g, " ")} from ${connName(q.connection)}`);
      }
    } else if (q.kind === "script") {
      readSet.add(`Runs a read-only check (${q.automationId.replace(/[_-]+/g, " ")})`);
    }
  }

  const addAction = (label: string, connection: string) => {
    writeSet.add(`${label} via ${connName(connection)}`);
  };

  for (const comp of Object.values(doc.components)) {
    if (comp.type === "table") {
      if (comp.batchAction) addAction(comp.batchAction.label, comp.batchAction.connection);
      for (const btn of comp.rowButtons ?? []) {
        if (btn.action) addAction(btn.action.label || btn.label, btn.action.connection);
      }
    } else if (comp.type === "detail") {
      for (const act of comp.actions ?? []) addAction(act.label, act.connection);
    } else if (comp.type === "form") {
      addAction(comp.submitLabel || comp.title || "Submit form", comp.connection);
    } else if (comp.type === "widget" && comp.kind === "button" && comp.action === "tool" && comp.toolAction) {
      addAction(comp.toolAction.label || comp.label, comp.toolAction.connection);
    } else if (comp.type === "recordComments" && comp.allowAdd) {
      addAction("Add comments", comp.connection);
    }
  }
  for (const act of Object.values(doc.actions ?? {})) {
    addAction(act.label, act.connection);
  }

  return { reads: [...readSet], writes: [...writeSet] };
}

/** Human-friendly description of a source error kind (no technical codes). */
export function friendlySourceError(kind: AppSourceErrorKind | undefined, fallback?: string): { title: string; hint: string } {
  switch (kind) {
    case "not_signed_in":
      return { title: "Sign in needed", hint: fallback || "Sign in to this connection so the page can load your data." };
    case "not_allowed":
      return { title: "You don't have access to this", hint: fallback || "Your account isn't allowed to view these records." };
    case "server_away":
      return { title: "Couldn't reach the service", hint: fallback || "The connection isn't answering right now. Try again in a moment." };
    case "too_slow":
      return { title: "Taking too long to load", hint: fallback || "The service took too long to answer. Try again or narrow your filters." };
    case "changed":
      return { title: "Needs a quick update", hint: fallback || "The data behind this part changed. Ask Helm to update it." };
    default:
      return { title: "Couldn't load this part", hint: fallback || "Something went wrong while loading. Try again or ask Helm to fix it." };
  }
}

/** Convert any RPC/network error into one short, plain sentence. */
export function plainError(error: unknown, fallback = "Something went wrong. Please try again."): string {
  if (error instanceof PodUnreachableError) return "You're offline. We'll try again when you're back.";
  if (error instanceof HelmRpcError) {
    if (error.code === "unavailable") return "This feature isn't turned on yet on this computer.";
    if (error.code === "unauthorized") return "Please sign in again to continue.";
    if (error.code === "forbidden") return "You don't have permission to do that.";
    if (error.message?.trim()) return error.message.trim();
  }
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return fallback;
}

/** Plain-English label for a Company Setup item kind. */
export function setupKindLabel(kind: SetupItemKind): string {
  switch (kind) {
    case "app": return "Apps";
    case "connection": return "Tools";
    case "skill": return "Guides";
    case "fact": return "Company notes";
    case "site": return "Websites";
    case "dictation_word":
    case "dictation_snippet":
    case "dictation_config":
      return "Voice typing";
    case "schedule": return "Schedules";
    case "automation": return "Background tasks";
    case "habit": return "Preferences";
    case "harness": return "Assistants";
    case "first_step": return "First steps";
  }
}

/** Format a conflict's value preview in plain words (never raw JSON dumps). */
export function describeConflictValue(value: unknown): string {
  if (value === undefined || value === null) return "Removed";
  if (typeof value === "string") return value.length > 140 ? `${value.slice(0, 139)}…` : value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  if (Array.isArray(value)) return `${value.length} ${value.length === 1 ? "item" : "items"}`;
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    if (typeof obj.label === "string") return obj.label;
    if (typeof obj.title === "string") return obj.title;
    if (typeof obj.name === "string") return obj.name;
    if (typeof obj.text === "string") return obj.text.slice(0, 120);
    return `${Object.keys(obj).length} settings`;
  }
  return String(value);
}

/** Map a protocol Conflict option id ("mine" | "theirs" | "combine") to the RPC choice ("mine" | "theirs" | "both"). */
export function mapConflictChoice(optionId: Conflict["options"][number]["id"]): "mine" | "theirs" | "both" {
  return optionId === "combine" ? "both" : optionId;
}

/** Plain-English summary of differences between two versions of an app. */
export function diffSummaryWords(before: AppDoc, after: AppDoc): string {
  const diff = changes(before, after);
  if (diff.length === 0) return "No changes";
  return words(diff) || `${diff.length} ${diff.length === 1 ? "change" : "changes"}`;
}

// ---------------------------------------------------------------------------
// Working-copy recovery buffer (nothing is lost on window close or offline)
// ---------------------------------------------------------------------------

const WORKING_PREFIX = "helm.apps.working.";

export interface WorkingCopySnapshot {
  appId: AppId;
  doc: AppDoc;
  baseDoc: AppDoc;
  savedAt: string;
}

export function readWorkingCopy(appId: AppId): WorkingCopySnapshot | undefined {
  try {
    if (typeof localStorage === "undefined") return undefined;
    const raw = localStorage.getItem(WORKING_PREFIX + appId);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as WorkingCopySnapshot;
    if (parsed?.appId === appId && parsed.doc && parsed.baseDoc) return parsed;
  } catch { /* ignore */ }
  return undefined;
}

export function writeWorkingCopy(snapshot: WorkingCopySnapshot): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(WORKING_PREFIX + snapshot.appId, JSON.stringify(snapshot));
    }
  } catch { /* ignore quota errors */ }
}

export function clearWorkingCopy(appId: AppId): void {
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.removeItem(WORKING_PREFIX + appId);
    }
  } catch { /* ignore */ }
}

/**
 * Reconcile a local working copy with a newer server version when two windows or
 * another computer changed the same app. Uses Helm's deterministic 3-way merge so
 * neither side's edits vanish.
 */
export function reconcileWorkingCopy(
  baseDoc: AppDoc,
  localDoc: AppDoc,
  serverDoc: AppDoc,
): { merged: AppDoc; hadOverlap: boolean; summary: string } {
  const res = merge(baseDoc, localDoc, serverDoc, { itemKind: "app", itemId: localDoc.id });
  const resultDoc: AppDoc = { ...res.result, revision: serverDoc.revision };
  const newsWords = res.news.length > 0 ? words(res.news) : "";
  return {
    merged: resultDoc,
    hadOverlap: res.conflicts.length > 0,
    summary: res.conflicts.length > 0
      ? "Another window changed the same part. Your version was kept."
      : newsWords
        ? `Combined changes from another window: ${newsWords}`
        : "Updated with changes from another window.",
  };
}

/** Helper to check whether an AppSummary needs a quiet attention dot on Apps home. */
export function appHasAttentionDot(app: Pick<AppSummary, "hasNews" | "conflictCount">): boolean {
  return app.hasNews || app.conflictCount > 0;
}

/** Resolve a StudioLink target record id from a row/params context. */
export function resolveLinkParam(
  value: { const: unknown } | { param: string } | { row: string },
  ctx: { row?: Record<string, unknown>; params?: Record<string, string | number | boolean> },
): string | number | boolean | undefined {
  if ("const" in value) {
    const v = value.const;
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
    return undefined;
  }
  if ("param" in value) return ctx.params?.[value.param];
  if ("row" in value && ctx.row) {
    const parts = value.row.split(".");
    let cur: unknown = ctx.row;
    for (const part of parts) {
      if (cur && typeof cur === "object" && part in (cur as Record<string, unknown>)) {
        cur = (cur as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    if (typeof cur === "string" || typeof cur === "number" || typeof cur === "boolean") return cur;
  }
  return undefined;
}

/** Resolve all params of a page/app link. */
export function resolveLinkParams(
  link: Extract<StudioLink, { kind: "page" | "app" }>,
  ctx: { row?: Record<string, unknown>; params?: Record<string, string | number | boolean> },
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [k, v] of Object.entries(link.params ?? {})) {
    const resolved = resolveLinkParam(v, ctx);
    if (resolved !== undefined) out[k] = resolved;
  }
  return out;
}
