import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalJson, sha256Hex } from "@helm/protocol";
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
      ensurePrivateDir0700(dir);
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
    writePrivateFile0600(this.filePath, JSON.stringify(obj));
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
      writePrivateFile0600(this.filePath, "{}");
    }
  }
}
