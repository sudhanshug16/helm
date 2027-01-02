import { type AppAction, type AppDoc, AppDocSchema } from "./apps";
import { canonicalJson, sha256Hex } from "./canonical";

/**
 * Single canonical capability summary for an `AppDoc`, computed after filling in
 * all schema defaults (including defaults that write, such as `recordComments.allowAdd !== false`).
 *
 * Used everywhere: Hub approval analysis & cards, Desktop & Mobile Share sheets,
 * and the agent's `helm_app_share` confirmation question.
 */

export interface NormalizedConnectionCap {
  slot: string;
  name: string;
  url: string | null;
  template: string | null;
  isStdio: boolean;
  displayTarget: string;
}

export interface NormalizedWriteActionCap {
  key: string;
  label: string;
  connection: string;
  tool: string;
  fixedArgsJson: string;
  /** 2 = always asks confirmation; 1 = skipIfUndoable; 0 = no confirm block. */
  confirmLevel: 0 | 1 | 2;
}

export interface AppCapabilitiesSummary {
  /** Plain-English summary of what the app reads (for approvals and share sheets). */
  reads: string[];
  /** Plain-English summary of what the app can change (for approvals and share sheets). */
  writes: string[];
  /** Compact `connection:resource|tool` or `script:id` read keys. */
  readKeys: string[];
  /** Compact `connection:tool` write keys for every executable write in the document. */
  writeKeys: string[];
  connections: Map<string, NormalizedConnectionCap>;
  writeConnections: Set<string>;
  writeActions: Map<string, NormalizedWriteActionCap>;
  scriptQueries: Map<string, { automationId: string; sig: string }>;
  stdioConnections: Set<string>;
  codePartIds: Set<string>;
}

export function isStdioSpecifier(value: string | undefined): boolean {
  if (!value) return false;
  const trimmed = value.trim().toLowerCase();
  return trimmed === "stdio" || trimmed.startsWith("stdio:") || /^stdio\s/.test(trimmed);
}

export function normalizeConnectionUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (isStdioSpecifier(trimmed)) {
    return trimmed.replace(/\s+/g, " ");
  }
  try {
    const u = new URL(trimmed);
    const pathname = u.pathname.replace(/\/+$/, "") || "";
    return `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${pathname}${u.search}`;
  } catch {
    return trimmed.replace(/\/+$/, "");
  }
}

export function normalizeConnectionTemplate(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed || null;
}

function extractFixedArgsJson(input: Record<string, unknown> | undefined): string {
  const fixed: Record<string, unknown> = {};
  if (input) {
    for (const [k, v] of Object.entries(input).sort(([a], [b]) => a.localeCompare(b))) {
      if (v && typeof v === "object" && !Array.isArray(v) && "const" in v) {
        fixed[k] = (v as { const: unknown }).const;
      }
    }
  }
  return canonicalJson(fixed);
}

function confirmLevelOf(
  confirm: AppAction["confirm"] | { title: string; skipIfUndoable?: boolean } | undefined,
): 0 | 1 | 2 {
  if (!confirm) return 0;
  return "skipIfUndoable" in confirm && confirm.skipIfUndoable === true ? 1 : 2;
}

/**
 * Compute everything an `AppDoc` reads, writes, connects to, or runs as code/script.
 * Always evaluates the document with schema defaults applied (`recordComments.allowAdd`
 * defaults to enabled unless explicitly `false`).
 */
export function summarizeAppCapabilities(rawDoc: AppDoc): AppCapabilitiesSummary {
  const parsed = AppDocSchema.safeParse(rawDoc);
  const doc = parsed.success ? parsed.data : rawDoc;

  const reads = new Set<string>();
  const writes = new Set<string>();
  const readKeys = new Set<string>();
  const writeKeys = new Set<string>();
  const connections = new Map<string, NormalizedConnectionCap>();
  const writeConnections = new Set<string>();
  const writeActions = new Map<string, NormalizedWriteActionCap>();
  const scriptQueries = new Map<string, { automationId: string; sig: string }>();
  const stdioConnections = new Set<string>();
  const codePartIds = new Set<string>();

  const ensureSlot = (slotRaw: string) => {
    const slot = slotRaw.trim();
    if (!slot || connections.has(slot)) return;
    connections.set(slot, {
      slot,
      name: slot,
      url: null,
      template: null,
      isStdio: isStdioSpecifier(slot),
      displayTarget: slot,
    });
    if (isStdioSpecifier(slot)) stdioConnections.add(slot);
  };

  for (const [slotRaw, conn] of Object.entries(doc.connections ?? {})) {
    const slot = slotRaw.trim();
    const url = normalizeConnectionUrl(conn.url);
    const template = normalizeConnectionTemplate(conn.template);
    const isStdio = isStdioSpecifier(conn.template) || isStdioSpecifier(conn.url);
    if (isStdio) stdioConnections.add(slot);
    connections.set(slot, {
      slot,
      name: conn.name?.trim() || slot,
      url,
      template,
      isStdio,
      displayTarget: url ?? template ?? slot,
    });
  }

  const connLabel = (slotRaw: string): string => {
    const slot = slotRaw.trim();
    return connections.get(slot)?.name || slot;
  };

  const humanReadTool = (connection: string, tool: string, args?: Record<string, unknown>): string => {
    const connName = connLabel(connection);
    const resRaw =
      args?.resource && typeof args.resource === "object" && "const" in (args.resource as Record<string, unknown>)
        ? (args.resource as Record<string, unknown>).const
        : undefined;
    const niceRes = typeof resRaw === "string" && resRaw.trim() ? resRaw.trim().replace(/[_-]+/g, " ") : undefined;
    const niceTool = tool.replace(/^records_/, "").replace(/[_-]+/g, " ").trim();
    if (tool === "records_aggregate") {
      return niceRes ? `Reads counts of ${niceRes} from ${connName}` : `Reads summary counts from ${connName}`;
    }
    if (tool === "records_query" || tool === "records_list" || tool === "records_get") {
      return niceRes ? `Reads ${niceRes} from ${connName}` : `Reads records from ${connName}`;
    }
    return `Reads ${niceTool} from ${connName}`;
  };

  const humanWriteLabel = (label: string, tool: string): string => {
    const cleanLabel = label.trim();
    const isRawSlug = !cleanLabel || cleanLabel.includes(".") || /^[a-z0-9_]+$/.test(cleanLabel);
    if (!isRawSlug) return cleanLabel;
    if (/^records_update$/i.test(tool) || /^update_/i.test(tool)) return "Change records";
    if (/^records_create$/i.test(tool) || /^create_/i.test(tool)) return "Add records";
    if (/^records_delete$/i.test(tool) || /^delete_/i.test(tool)) return "Delete records";
    const nice = tool.replace(/[_-]+/g, " ").trim();
    return nice ? nice.charAt(0).toUpperCase() + nice.slice(1) : tool;
  };

  const formatConnectionList = (): string => {
    const names = [...connections.values()]
      .sort((a, b) => a.slot.localeCompare(b.slot))
      .map((c) => c.name);
    if (names.length === 0) return "your connected tools";
    if (names.length === 1) return names[0]!;
    if (names.length === 2) return `${names[0]} and ${names[1]}`;
    return `${names.slice(0, -1).join(", ")}, and ${names[names.length - 1]}`;
  };

  for (const [qid, q] of Object.entries(doc.queries)) {
    if (q.kind === "script") {
      reads.add(`Runs its own code. Can read everything that ${formatConnectionList()} lets you read.`);
      readKeys.add(`script:${q.automationId}`);
      scriptQueries.set(qid, {
        automationId: q.automationId,
        sig: canonicalJson({
          automationId: q.automationId,
          args: q.args ?? {},
          resultPath: q.resultPath ?? null,
          entryFile: q.entryFile ?? null,
          codeHash: q.code !== undefined ? sha256Hex(q.code) : null,
        }),
      });
    } else if (q.kind === "tool") {
      ensureSlot(q.connection);
      reads.add(humanReadTool(q.connection, q.tool, q.args));
      readKeys.add(`${q.connection}:${q.tool}`);
    } else if (q.kind === "aggregate") {
      ensureSlot(q.connection);
      const niceRes = q.resource.replace(/[_-]+/g, " ").trim();
      reads.add(`Reads counts of ${niceRes} from ${connLabel(q.connection)}`);
      readKeys.add(`${q.connection}:${q.resource}`);
    } else {
      ensureSlot(q.connection);
      const niceRes = q.resource.replace(/[_-]+/g, " ").trim();
      reads.add(`Reads ${niceRes} from ${connLabel(q.connection)}`);
      readKeys.add(`${q.connection}:${q.resource}`);
    }
  }

  const recordWrite = (
    key: string,
    label: string,
    connectionRaw: string,
    toolRaw: string,
    input: Record<string, unknown> | undefined,
    confirm: AppAction["confirm"] | { title: string; skipIfUndoable?: boolean } | undefined,
  ) => {
    const connection = connectionRaw.trim();
    const tool = toolRaw.trim();
    ensureSlot(connection);
    writeConnections.add(connection);
    const displayLabel = humanWriteLabel(label, tool);
    writes.add(`${displayLabel} via ${connLabel(connection)}`);
    writeKeys.add(`${connection}:${tool}`);
    writeActions.set(key, {
      key,
      label: label.trim() || `${connection}.${tool}`,
      connection,
      tool,
      fixedArgsJson: extractFixedArgsJson(input),
      confirmLevel: confirmLevelOf(confirm),
    });
  };

  for (const [aid, act] of Object.entries(doc.actions ?? {})) {
    recordWrite(`action:${aid}`, act.label, act.connection, act.tool, act.input, act.confirm);
  }
  for (const [cid, comp] of Object.entries(doc.components)) {
    if (comp.type === "code") {
      codePartIds.add(cid);
    } else if (comp.type === "table") {
      if (comp.batchAction) {
        recordWrite(
          `table:${cid}:batch`,
          comp.batchAction.label,
          comp.batchAction.connection,
          comp.batchAction.tool,
          comp.batchAction.input,
          comp.batchAction.confirm,
        );
      }
      for (const [idx, btn] of (comp.rowButtons ?? []).entries()) {
        if (btn.action) {
          recordWrite(
            `table:${cid}:row:${btn.id ?? idx}`,
            btn.action.label || btn.label,
            btn.action.connection,
            btn.action.tool,
            btn.action.input,
            btn.action.confirm,
          );
        }
      }
    } else if (comp.type === "detail") {
      for (const [idx, act] of (comp.actions ?? []).entries()) {
        recordWrite(`detail:${cid}:act:${act.id ?? idx}`, act.label, act.connection, act.tool, act.input, act.confirm);
      }
    } else if (comp.type === "form") {
      recordWrite(
        `form:${cid}`,
        comp.title || comp.submitLabel || `${comp.connection}.${comp.tool}`,
        comp.connection,
        comp.tool,
        comp.fixedInput,
        comp.confirm,
      );
      for (const field of comp.fields ?? []) {
        if (field.lookup) {
          ensureSlot(field.lookup.connection);
          reads.add(`Reads ${field.lookup.resource} from ${connLabel(field.lookup.connection)}`);
          readKeys.add(`${field.lookup.connection}:${field.lookup.resource}`);
        }
      }
    } else if (comp.type === "widget" && comp.kind === "button" && comp.toolAction) {
      recordWrite(
        `button:${cid}`,
        comp.toolAction.label || comp.label,
        comp.toolAction.connection,
        comp.toolAction.tool,
        comp.toolAction.input,
        comp.toolAction.confirm,
      );
    } else if (comp.type === "recordHistory") {
      ensureSlot(comp.connection);
      reads.add(`Reads history of ${comp.resource} from ${connLabel(comp.connection)}`);
      readKeys.add(`${comp.connection}:record_versions`);
    } else if (comp.type === "recordComments") {
      ensureSlot(comp.connection);
      reads.add(`Reads comments on ${comp.resource} from ${connLabel(comp.connection)}`);
      readKeys.add(`${comp.connection}:record_comments`);
      // `allowAdd` defaults to enabled (`allowAdd !== false`) across desktop, mobile, and daemon.
      if (comp.allowAdd !== false) {
        recordWrite(
          `comments:${cid}:add`,
          comp.label || `Add comment on ${comp.resource}`,
          comp.connection,
          "record_comment_add",
          { resource: { const: comp.resource } },
          { title: "Add comment?" },
        );
      }
      if (comp.allowDelete === true) {
        recordWrite(
          `comments:${cid}:delete`,
          comp.label || `Delete comment on ${comp.resource}`,
          comp.connection,
          "record_comment_delete",
          { resource: { const: comp.resource } },
          { title: "Delete comment?" },
        );
      }
    }
  }

  return {
    reads: [...reads].sort(),
    writes: [...writes].sort(),
    readKeys: [...readKeys].sort(),
    writeKeys: [...writeKeys].sort(),
    connections,
    writeConnections,
    writeActions,
    scriptQueries,
    stdioConnections,
    codePartIds,
  };
}
