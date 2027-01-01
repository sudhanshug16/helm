import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  canonicalJson,
  readField,
  sha256Hex,
  type AppDoc,
  type PageId,
  type QueryId,
  type StudioRow,
} from "@helm/protocol";
import type { McpToolInfo } from "../tools/mcp-client";
import { ensurePrivateDir0700, writePrivateFile0600 } from "./answer-cache";
import { APPS_CACHE_DIR } from "./company-caches";

export interface ToolSchemaSnapshot {
  name: string;
  inputSchemaHash: string;
  required: string[];
  /** Map of property name -> normalized JSON Schema type string (e.g. "string", "integer|string"). */
  properties: Record<string, string>;
  additionalProperties: boolean;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  undoableHint?: boolean;
}

export interface ConnectionSchemaSnapshot {
  connectionId: string;
  capturedAt: string;
  tools: Record<string, ToolSchemaSnapshot>;
}

export interface ToolSchemaChange {
  connectionId: string;
  tool: string;
  kind: "removed" | "changed";
  summary: string;
  previous?: ToolSchemaSnapshot;
  current?: ToolSchemaSnapshot;
}

const DAILY_WATCH_MS = 24 * 60 * 60_000;

function normalizeType(prop: unknown): string {
  if (!prop || typeof prop !== "object") return "any";
  const p = prop as { type?: unknown; enum?: unknown };
  if (Array.isArray(p.type)) return [...p.type].map(String).sort().join("|");
  if (typeof p.type === "string") return p.type;
  if (Array.isArray(p.enum)) return "enum";
  return "any";
}

/** Extract whether a tool explicitly declares itself undo-able via `_meta.ui.undoable` or annotations. */
export function toolUndoableHint(tool: McpToolInfo): boolean {
  const raw = tool as unknown as {
    annotations?: Record<string, unknown>;
    _meta?: { ui?: { undoable?: unknown } };
  };
  if (raw._meta?.ui?.undoable === true) return true;
  if (raw.annotations?.undoableHint === true) return true;
  return false;
}

/** Extract optional `_meta.ui` hints from an MCP tool definition. */
export function toolUiMeta(tool: McpToolInfo): {
  confirm?: string;
  reasonField?: string;
  undoable?: boolean;
  lookupResource?: Record<string, { resource: string; labelField?: string }>;
} {
  const raw = tool as unknown as { _meta?: { ui?: Record<string, unknown> } };
  const ui = raw._meta?.ui;
  if (!ui || typeof ui !== "object") return {};
  return {
    ...(typeof ui.confirm === "string" ? { confirm: ui.confirm } : {}),
    ...(typeof ui.reasonField === "string" ? { reasonField: ui.reasonField } : {}),
    ...(ui.undoable === true ? { undoable: true } : {}),
    ...(ui.lookupResource && typeof ui.lookupResource === "object"
      ? { lookupResource: ui.lookupResource as Record<string, { resource: string; labelField?: string }> }
      : {}),
  };
}

/** Build a deterministic, secret-free snapshot of one MCP tool's input contract. */
export function snapshotToolSchema(tool: McpToolInfo): ToolSchemaSnapshot {
  const schema = tool.inputSchema && typeof tool.inputSchema === "object" ? tool.inputSchema : {};
  const rawProps = schema.properties && typeof schema.properties === "object" ? (schema.properties as Record<string, unknown>) : {};
  const properties: Record<string, string> = {};
  for (const key of Object.keys(rawProps).sort()) {
    properties[key] = normalizeType(rawProps[key]);
  }
  const required = Array.isArray(schema.required)
    ? [...new Set((schema.required as unknown[]).filter((r): r is string => typeof r === "string"))].sort()
    : [];
  const additionalProperties = schema.additionalProperties !== false;
  const annotations = tool.annotations ?? {};
  const readOnlyHint = typeof annotations.readOnlyHint === "boolean" ? annotations.readOnlyHint : undefined;
  const destructiveHint = typeof annotations.destructiveHint === "boolean" ? annotations.destructiveHint : undefined;
  const idempotentHint = typeof annotations.idempotentHint === "boolean" ? annotations.idempotentHint : undefined;
  const undoableHint = toolUndoableHint(tool) ? true : undefined;

  return {
    name: tool.name,
    inputSchemaHash: sha256Hex(canonicalJson(schema)),
    required,
    properties,
    additionalProperties,
    ...(readOnlyHint !== undefined ? { readOnlyHint } : {}),
    ...(destructiveHint !== undefined ? { destructiveHint } : {}),
    ...(idempotentHint !== undefined ? { idempotentHint } : {}),
    ...(undoableHint !== undefined ? { undoableHint } : {}),
  };
}

/**
 * Compare two snapshots of the same tool and return a plain-English diff when
 * the tool's input contract changed, or `null` if unchanged.
 */
export function diffToolSnapshot(prev: ToolSchemaSnapshot, next: ToolSchemaSnapshot): string | null {
  if (prev.inputSchemaHash === next.inputSchemaHash) return null;
  const changes: string[] = [];
  const addedReq = next.required.filter((r) => !prev.required.includes(r));
  const removedProps = Object.keys(prev.properties).filter((k) => !(k in next.properties));
  const addedProps = Object.keys(next.properties).filter((k) => !(k in prev.properties));
  const changedTypes = Object.keys(prev.properties).filter(
    (k) => k in next.properties && prev.properties[k] !== next.properties[k],
  );

  if (addedReq.length > 0) changes.push(`now requires ${addedReq.map((r) => `"${r}"`).join(", ")}`);
  if (removedProps.length > 0) changes.push(`removed ${removedProps.map((r) => `"${r}"`).join(", ")}`);
  if (changedTypes.length > 0) {
    changes.push(
      `changed type of ${changedTypes.map((k) => `"${k}" (${prev.properties[k]} -> ${next.properties[k]})`).join(", ")}`,
    );
  }
  if (changes.length === 0 && addedProps.length > 0) {
    // Purely optional new fields are backwards-compatible; do not break existing apps.
    return null;
  }
  if (changes.length === 0) {
    changes.push("input rules changed");
  }
  return `Tool "${next.name}" changed: ${changes.join("; ")}.`;
}

/**
 * Deterministically check whether a live tool definition still accepts `args`
 * (missing required args or unknown args when `additionalProperties: false`).
 * Returns a plain-English diff if incompatible, else `null`.
 */
export function checkToolArgsAgainstSchema(tool: McpToolInfo, args: Record<string, unknown>): string | null {
  const snap = snapshotToolSchema(tool);
  const problems: string[] = [];
  for (const req of snap.required) {
    const v = args[req];
    if (v === undefined || v === null || v === "") {
      problems.push(`now requires "${req}"`);
    }
  }
  if (!snap.additionalProperties) {
    for (const key of Object.keys(args)) {
      if (!(key in snap.properties)) {
        problems.push(`no longer accepts "${key}"`);
      }
    }
  }
  if (problems.length === 0) return null;
  return `Tool "${tool.name}" changed: ${problems.join("; ")}.`;
}

export interface OutputFieldDrift {
  missingFields: { field: string; label: string }[];
  objectFields: { field: string; label: string }[];
  message: string;
  schemaDiff: string;
}

function hasFieldPath(row: StudioRow, path: string): boolean {
  if (!path) return false;
  const parts = path.split(".");
  let cur: unknown = row;
  for (const part of parts) {
    if (cur === null || typeof cur !== "object" || Array.isArray(cur)) return false;
    if (!Object.prototype.hasOwnProperty.call(cur, part)) return false;
    cur = (cur as Record<string, unknown>)[part];
  }
  return true;
}

function humanFieldLabel(field: string, label?: string): string {
  const clean = label?.trim();
  if (clean) return clean;
  const leaf = field.split(".").pop() ?? field;
  const spaced = leaf.replace(/[_-]+/g, " ").trim();
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : field;
}

function formatQuotedList(labels: readonly string[]): string {
  const quoted = labels.map((l) => `"${l}"`);
  if (quoted.length <= 1) return quoted[0] ?? "";
  if (quoted.length === 2) return `${quoted[0]} and ${quoted[1]}`;
  return `${quoted.slice(0, -1).join(", ")}, and ${quoted[quoted.length - 1]}`;
}

/** Collect every field shown by components bound to `queryId` on `pageId`. */
function shownFieldsForQuery(doc: AppDoc, pageId: PageId, queryId: QueryId): { field: string; label: string; scalar: boolean }[] {
  const seen = new Map<string, { field: string; label: string; scalar: boolean }>();
  const add = (field: string | undefined, label: string | undefined, scalar = true) => {
    if (!field || seen.has(field)) return;
    seen.set(field, { field, label: humanFieldLabel(field, label), scalar });
  };
  const page = doc.pages[pageId];
  if (!page) return [];
  for (const comp of Object.values(doc.components)) {
    if (comp.type === "table") {
      if (comp.query === queryId) {
        for (const col of comp.columns) {
          if (!col.from) add(col.field, col.label, true);
        }
      }
      for (const col of comp.columns) {
        if (col.from === queryId) add(col.field, col.label, true);
      }
    } else if (comp.type === "detail" && comp.query === queryId) {
      if (comp.titleField) add(comp.titleField, undefined, true);
      for (const f of comp.fields) add(f.field, f.label, true);
    } else if (comp.type === "media" && comp.query === queryId) {
      add(comp.valueField, comp.label, true);
    } else if (comp.type === "custom" && comp.query === queryId && comp.fields) {
      for (const [propName, fieldPath] of Object.entries(comp.fields)) {
        add(fieldPath, propName, true);
      }
    } else if (comp.type === "widget" && "query" in comp && comp.query === queryId) {
      if ("labelField" in comp && comp.labelField) add(comp.labelField, comp.label, true);
      if ("valueField" in comp && comp.valueField) {
        const isRawJson = comp.kind === "jsonExplorer" || comp.kind === "codeViewer";
        add(comp.valueField, comp.label, !isRawJson);
      }
      if ("categoryField" in comp && comp.categoryField) add(comp.categoryField, undefined, true);
      if ("latField" in comp && comp.latField) add(comp.latField, "Latitude", true);
      if ("lngField" in comp && comp.lngField) add(comp.lngField, "Longitude", true);
    }
  }
  return [...seen.values()];
}

/**
 * Detect when a field the app displays is missing in every returned row (or changed from
 * scalar values into nested objects in every row), so the app names the missing field in
 * plain words, offers agent repair, and keeps the last good rows.
 */
export function detectOutputFieldDrift(
  doc: AppDoc,
  pageId: PageId,
  queryId: QueryId,
  rows: readonly StudioRow[],
  serviceLabel: string,
): OutputFieldDrift | null {
  if (rows.length === 0) return null;
  const shown = shownFieldsForQuery(doc, pageId, queryId);
  if (shown.length === 0) return null;

  const sample = rows.slice(0, 50);
  const missingFields: { field: string; label: string }[] = [];
  const objectFields: { field: string; label: string }[] = [];

  for (const spec of shown) {
    if (sample.every((r) => !hasFieldPath(r, spec.field))) {
      missingFields.push({ field: spec.field, label: spec.label });
      continue;
    }
    if (spec.scalar) {
      const nonNullValues = sample
        .map((r) => readField(r, spec.field))
        .filter((v) => v !== undefined && v !== null);
      if (
        nonNullValues.length > 0 &&
        nonNullValues.every((v) => typeof v === "object" && !Array.isArray(v))
      ) {
        objectFields.push({ field: spec.field, label: spec.label });
      }
    }
  }

  if (missingFields.length === 0 && objectFields.length === 0) return null;

  const parts: string[] = [];
  const diffParts: string[] = [];

  if (missingFields.length > 0) {
    const labels = missingFields.map((m) => m.label);
    parts.push(
      labels.length === 1
        ? `The ${formatQuotedList(labels)} field is no longer in the data from ${serviceLabel}.`
        : `The ${formatQuotedList(labels)} fields are no longer in the data from ${serviceLabel}.`,
    );
    diffParts.push(`Missing fields: ${missingFields.map((m) => `${m.label} (${m.field})`).join(", ")}`);
  }
  if (objectFields.length > 0) {
    const labels = objectFields.map((m) => m.label);
    parts.push(
      labels.length === 1
        ? `The ${formatQuotedList(labels)} field changed format in ${serviceLabel}.`
        : `The ${formatQuotedList(labels)} fields changed format in ${serviceLabel}.`,
    );
    diffParts.push(`Changed field format: ${objectFields.map((m) => `${m.label} (${m.field})`).join(", ")}`);
  }

  parts.push("Let the agent repair it.");
  return {
    missingFields,
    objectFields,
    message: parts.join(" "),
    schemaDiff: diffParts.join("; "),
  };
}

/**
 * Pod-local tool schema watcher.
 *
 * Detects changed tools deterministically on:
 * 1. Page open (comparing expected args & previously recorded snapshot against live `tools/list`)
 * 2. Tool failure (re-fetching `tools/list` to tell a changed tool apart from a generic error)
 * 3. Daily metadata diff across connected servers (never runs unattended LLM rewrites)
 */
export class AppSchemaWatch {
  private readonly filePath?: string;
  private snapshots = new Map<string, ConnectionSchemaSnapshot>();
  private changesByConnection = new Map<string, ToolSchemaChange[]>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly clock: () => Date;

  constructor(opts: { dataDir?: string; clock?: () => Date } = {}) {
    this.clock = opts.clock ?? (() => new Date());
    if (opts.dataDir) {
      const dir = join(opts.dataDir, APPS_CACHE_DIR);
      try {
        ensurePrivateDir0700(dir);
      } catch {
        // Cache directory errors must never crash startup.
      }
      this.filePath = join(dir, "tool-schemas.json");
      this.load();
    }
  }

  private load(): void {
    if (!this.filePath || !existsSync(this.filePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.filePath, "utf8")) as Record<string, ConnectionSchemaSnapshot>;
      if (raw && typeof raw === "object") {
        for (const [connId, snap] of Object.entries(raw)) {
          if (snap && snap.tools) this.snapshots.set(connId, snap);
        }
      }
    } catch {
      // Ignore corrupt cache
    }
  }

  private persist(): void {
    if (!this.filePath) return;
    const obj: Record<string, ConnectionSchemaSnapshot> = {};
    for (const [k, v] of this.snapshots.entries()) obj[k] = v;
    try {
      writePrivateFile0600(this.filePath, JSON.stringify(obj));
    } catch {
      // Schema cache persistence is best-effort; never fail a live page or action.
    }
  }

  /** Record `tools/list` for a connection and return any breaking schema changes compared to the previous snapshot. */
  observeTools(connectionId: string, tools: readonly McpToolInfo[]): ToolSchemaChange[] {
    const prev = this.snapshots.get(connectionId);
    const nextTools: Record<string, ToolSchemaSnapshot> = {};
    for (const t of tools) nextTools[t.name] = snapshotToolSchema(t);

    const changes: ToolSchemaChange[] = [];
    if (prev) {
      for (const [name, oldSnap] of Object.entries(prev.tools)) {
        const curSnap = nextTools[name];
        if (!curSnap) {
          changes.push({
            connectionId,
            tool: name,
            kind: "removed",
            summary: `Tool "${name}" is no longer offered by "${connectionId}".`,
            previous: oldSnap,
          });
        } else {
          const diff = diffToolSnapshot(oldSnap, curSnap);
          if (diff) {
            changes.push({
              connectionId,
              tool: name,
              kind: "changed",
              summary: diff,
              previous: oldSnap,
              current: curSnap,
            });
          }
        }
      }
    }

    this.snapshots.set(connectionId, {
      connectionId,
      capturedAt: this.clock().toISOString(),
      tools: nextTools,
    });
    if (changes.length > 0) {
      this.changesByConnection.set(connectionId, changes);
    } else if (!prev) {
      this.changesByConnection.delete(connectionId);
    }
    this.persist();
    return changes;
  }

  /** Return the last recorded change for a specific `(connectionId, tool)` if any. */
  getToolChange(connectionId: string, toolName: string): ToolSchemaChange | undefined {
    return this.changesByConnection.get(connectionId)?.find((c) => c.tool === toolName);
  }

  /** Return all currently detected changes across all watched connections. */
  allChanges(): ToolSchemaChange[] {
    return [...this.changesByConnection.values()].flat();
  }

  /** Refresh `tools/list` on the given connections and report all detected schema changes. */
  async scanConnections(
    connectionIds: readonly string[],
    discoverTools: (connectionId: string, opts: { refresh: true }) => Promise<McpToolInfo[]>,
  ): Promise<ToolSchemaChange[]> {
    const all: ToolSchemaChange[] = [];
    for (const id of connectionIds) {
      try {
        const tools = await discoverTools(id, { refresh: true });
        all.push(...this.observeTools(id, tools));
      } catch {
        // Offline or sign-in required connections are skipped quietly during periodic scan.
      }
    }
    return all;
  }

  /** Start a daily background check (unref'd so it never keeps process exit waiting). */
  startDaily(
    getConnectionIds: () => string[],
    discoverTools: (connectionId: string, opts: { refresh: true }) => Promise<McpToolInfo[]>,
    onChanges?: (changes: ToolSchemaChange[]) => void,
    intervalMs = DAILY_WATCH_MS,
  ): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.scanConnections(getConnectionIds(), discoverTools).then((changes) => {
        if (changes.length > 0) onChanges?.(changes);
      });
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  purgeAll(): void {
    this.snapshots.clear();
    this.changesByConnection.clear();
    if (this.filePath && existsSync(this.filePath)) {
      try {
        writePrivateFile0600(this.filePath, "{}");
      } catch {
        // ignore on unwritable disk
      }
    }
  }
}
