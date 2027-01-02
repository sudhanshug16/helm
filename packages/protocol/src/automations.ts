import { z } from "zod";
import { HubNPlusOneWarningSchema, AutomationRunStatusSchema, AutomationTriggerKindSchema } from "./hub";

/**
 * Apps & Automations: small TypeScript programs that call MCP tools under a
 * hard budget, run manually or by Helm in a schedule's turn, and optionally render a
 * UI — either a structured `AutomationUiSpec` drawn by Helm's UI Kit, or a
 * sandboxed HTML document.
 */

/** Automation id: a lowercase slug, also its directory name in the automations repo. */
export const AutomationIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-_]{1,63}$/, "automation id must be a lowercase slug (2-64 chars)");
export type AutomationId = z.infer<typeof AutomationIdSchema>;

export const AutomationKindSchema = z.enum(["headless", "ui"]);
export type AutomationKind = z.infer<typeof AutomationKindSchema>;

export const AutomationScopeSchema = z.enum(["personal", "shared"]);
export type AutomationScope = z.infer<typeof AutomationScopeSchema>;

export const AutomationUiModeSchema = z.enum(["structured", "sandbox"]);
export type AutomationUiMode = z.infer<typeof AutomationUiModeSchema>;

/** Hard per-run limits; exceeding any ends the run with `budget_exceeded`. */
export const AutomationBudgetSchema = z.object({
  maxMcpCalls: z.number().int().positive().default(20),
  maxCallsPerTool: z.number().int().positive().default(5),
  maxDurationMs: z.number().int().positive().default(30_000),
  maxRowsReturned: z.number().int().positive().default(5_000),
  /** Abort (instead of warn) when an N+1 pattern is detected. */
  blockOnNPlusOne: z.boolean().default(false),
});
export type AutomationBudget = z.infer<typeof AutomationBudgetSchema>;

const AutomationManifestObject = z.object({
  id: AutomationIdSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().default(""),
  kind: AutomationKindSchema,
  scope: AutomationScopeSchema.default("personal"),
  version: z.string().min(1).default("1.0.0"),
  enabled: z.boolean().default(true),
  /** MCP server ids the automation needs; the runner refuses to start if any is missing. */
  requiredMcps: z.array(z.string().min(1)).default([]),
  budget: AutomationBudgetSchema.prefault({}),
  /** Only meaningful for `kind: "ui"`; defaults to `structured` there. */
  uiMode: AutomationUiModeSchema.optional(),
  entryFile: z.string().min(1).default("index.ts"),
  uiEntryFile: z.string().min(1).optional(),
  author: z.string().optional(),
  tags: z.array(z.string().min(1)).default([]),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

/** `automation.json` in an automation's directory. */
export const AutomationManifestSchema = AutomationManifestObject.transform((m) =>
  m.kind === "ui" && m.uiMode === undefined ? { ...m, uiMode: "structured" as const } : m,
);
export type AutomationManifest = z.output<typeof AutomationManifestSchema>;
export type AutomationManifestInput = z.input<typeof AutomationManifestSchema>;

export const AutomationSourceSchema = z.object({
  manifest: AutomationManifestSchema,
  code: z.string(),
  uiCode: z.string().optional(),
  /** Path of the automation directory inside its git repo (read-only, set by the pod). */
  repoPath: z.string().optional(),
});
export type AutomationSource = z.output<typeof AutomationSourceSchema>;

export const AutomationSummarySchema = z.object({
  manifest: AutomationManifestSchema,
  lastRunAt: z.string().nullable(),
  lastRunStatus: z.string().nullable(),
  recentNPlusOneCount: z.number().int().nonnegative(),
  recentErrorCount: z.number().int().nonnegative(),
});
export type AutomationSummary = z.output<typeof AutomationSummarySchema>;

/** Key under an MCP request/response `_meta` that carries Helm's automation budget + telemetry convention. */
export const HELM_MCP_META_KEY = "helm";

export const AutomationLogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export type AutomationLogLevel = z.infer<typeof AutomationLogLevelSchema>;

export const AutomationLogEntrySchema = z.object({
  ts: z.string(),
  level: AutomationLogLevelSchema,
  message: z.string(),
});
export type AutomationLogEntry = z.infer<typeof AutomationLogEntrySchema>;

export const AutomationRunTelemetrySchema = z.object({
  mcpCalls: z.number().int().nonnegative(),
  callsByTool: z.record(z.string(), z.number().int().nonnegative()),
  sqlCount: z.number().int().nonnegative(),
  rowsReturned: z.number().int().nonnegative(),
  nPlusOneWarnings: z.array(HubNPlusOneWarningSchema),
});
export type AutomationRunTelemetry = z.infer<typeof AutomationRunTelemetrySchema>;

/** Zeroed telemetry for a run that has not made any calls yet. */
export const emptyAutomationRunTelemetry = (): AutomationRunTelemetry => ({
  mcpCalls: 0,
  callsByTool: {},
  sqlCount: 0,
  rowsReturned: 0,
  nPlusOneWarnings: [],
});

export const AutomationRunRecordSchema = z.object({
  runId: z.string().min(1),
  automationId: z.string().min(1),
  automationName: z.string(),
  triggerKind: AutomationTriggerKindSchema,
  triggerEventId: z.string().nullable().optional(),
  status: AutomationRunStatusSchema,
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  resultJson: z.unknown().optional(),
  logs: z.array(AutomationLogEntrySchema),
  telemetry: AutomationRunTelemetrySchema,
  error: z.string().nullable().optional(),
});
export type AutomationRunRecord = z.infer<typeof AutomationRunRecordSchema>;

// ---------------------------------------------------------------------------
// Structured UI Kit spec
// ---------------------------------------------------------------------------

export const AutomationUiToneSchema = z.enum(["neutral", "accent", "ok", "warn", "danger"]);
export type AutomationUiTone = z.infer<typeof AutomationUiToneSchema>;

export const AutomationUiConfirmSchema = z.object({
  title: z.string(),
  message: z.string(),
  confirmLabel: z.string().optional(),
});
export type AutomationUiConfirm = z.infer<typeof AutomationUiConfirmSchema>;

/** A button that invokes the automation's `onAction(action, payload)` handler. */
export const AutomationUiActionDefSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  action: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).optional(),
  tone: AutomationUiToneSchema.optional(),
  confirm: AutomationUiConfirmSchema.optional(),
});
export type AutomationUiActionDef = z.infer<typeof AutomationUiActionDefSchema>;

export const AutomationUiFieldTypeSchema = z.enum(["text", "number", "select", "date", "boolean", "textarea"]);
export type AutomationUiFieldType = z.infer<typeof AutomationUiFieldTypeSchema>;

export const AutomationUiFieldSchema = z.object({
  name: z.string().min(1),
  label: z.string(),
  type: AutomationUiFieldTypeSchema,
  placeholder: z.string().optional(),
  required: z.boolean().optional(),
  defaultValue: z.unknown().optional(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
});
export type AutomationUiField = z.infer<typeof AutomationUiFieldSchema>;

export const AutomationUiColumnKindSchema = z.enum(["text", "number", "badge", "date", "mono"]);
export type AutomationUiColumnKind = z.infer<typeof AutomationUiColumnKindSchema>;

export const AutomationUiBlockSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("header"),
    title: z.string(),
    subtitle: z.string().optional(),
    badges: z.array(z.object({ label: z.string(), tone: AutomationUiToneSchema.optional() })).optional(),
    actions: z.array(AutomationUiActionDefSchema).optional(),
  }),
  z.object({
    type: z.literal("metrics"),
    items: z.array(
      z.object({
        label: z.string(),
        value: z.union([z.string(), z.number()]),
        delta: z.string().optional(),
        tone: AutomationUiToneSchema.optional(),
      }),
    ),
  }),
  z.object({
    type: z.literal("filters"),
    fields: z.array(AutomationUiFieldSchema),
    values: z.record(z.string(), z.unknown()).optional(),
    submitLabel: z.string().optional(),
  }),
  z.object({
    type: z.literal("table"),
    title: z.string().optional(),
    columns: z.array(z.object({ key: z.string(), label: z.string(), kind: AutomationUiColumnKindSchema.optional() })),
    rows: z.array(z.record(z.string(), z.unknown())),
    rowIdKey: z.string().default("id"),
    pagination: z
      .object({
        page: z.number().int().nonnegative(),
        pageSize: z.number().int().positive(),
        total: z.number().int().nonnegative(),
      })
      .optional(),
    rowActions: z.array(AutomationUiActionDefSchema).optional(),
    /** Action invoked (with the row as payload) when a row is opened. */
    detailAction: z.string().optional(),
    emptyMessage: z.string().optional(),
  }),
  z.object({
    type: z.literal("detail"),
    title: z.string(),
    subtitle: z.string().optional(),
    fields: z.array(
      z.object({
        label: z.string(),
        value: z.union([z.string(), z.number(), z.boolean(), z.null()]),
        mono: z.boolean().optional(),
      }),
    ),
    actions: z.array(AutomationUiActionDefSchema).optional(),
  }),
  z.object({
    type: z.literal("form"),
    title: z.string().optional(),
    description: z.string().optional(),
    action: z.string().min(1),
    fields: z.array(AutomationUiFieldSchema),
    submitLabel: z.string().optional(),
    confirm: AutomationUiConfirmSchema.optional(),
  }),
  z.object({
    type: z.literal("chart"),
    title: z.string().optional(),
    chartType: z.enum(["bar", "line", "sparkline"]),
    data: z.array(z.record(z.string(), z.unknown())),
    xKey: z.string(),
    yKey: z.string(),
    valueSuffix: z.string().optional(),
  }),
  z.object({ type: z.literal("markdown"), content: z.string() }),
  z.object({
    type: z.literal("alert"),
    tone: AutomationUiToneSchema,
    title: z.string().optional(),
    message: z.string(),
  }),
]);
export type AutomationUiBlock = z.infer<typeof AutomationUiBlockSchema>;

export const AutomationUiSpecSchema = z.object({
  title: z.string(),
  subtitle: z.string().optional(),
  blocks: z.array(AutomationUiBlockSchema),
  refreshIntervalSec: z.number().int().positive().optional(),
  toast: z.object({ tone: AutomationUiToneSchema.optional(), message: z.string() }).optional(),
});
export type AutomationUiSpec = z.infer<typeof AutomationUiSpecSchema>;

export const LEGACY_BLOCKS_BUTTONS_NOTICE = "The buttons of this page need to be set up again";
export const LEGACY_BLOCKS_BUTTONS_CTA = "Ask Helm to do it";

/**
 * Filter a live `blocks` spec so every button, row action, detail action, and form
 * names a declared `doc.actions` entry. Any legacy `onAction`-only interactive controls
 * are stripped (leaving all read-only views intact) and reported so the UI can show
 * a single calm notice ("The buttons of this page need to be set up again" + "Ask Helm to do it").
 */
export function filterBlocksSpecForDeclaredActions(
  spec: AutomationUiSpec,
  declaredActions: Readonly<Record<string, unknown>> | undefined,
): {
  spec: AutomationUiSpec;
  removedActions: string[];
  hasUndeclaredActions: boolean;
} {
  const hasAction = (name: string): boolean =>
    Boolean(declaredActions && Object.prototype.hasOwnProperty.call(declaredActions, name));
  const removed = new Set<string>();
  const nextBlocks: AutomationUiBlock[] = [];

  for (const block of spec.blocks) {
    if (block.type === "header") {
      if (block.actions && block.actions.length > 0) {
        const kept = block.actions.filter((a) => {
          if (hasAction(a.action)) return true;
          removed.add(a.action);
          return false;
        });
        nextBlocks.push(kept.length > 0 ? { ...block, actions: kept } : { ...block, actions: undefined });
      } else {
        nextBlocks.push(block);
      }
      continue;
    }
    if (block.type === "detail") {
      if (block.actions && block.actions.length > 0) {
        const kept = block.actions.filter((a) => {
          if (hasAction(a.action)) return true;
          removed.add(a.action);
          return false;
        });
        nextBlocks.push(kept.length > 0 ? { ...block, actions: kept } : { ...block, actions: undefined });
      } else {
        nextBlocks.push(block);
      }
      continue;
    }
    if (block.type === "table") {
      let nextRowActions = block.rowActions;
      if (block.rowActions && block.rowActions.length > 0) {
        const kept = block.rowActions.filter((a) => {
          if (hasAction(a.action)) return true;
          removed.add(a.action);
          return false;
        });
        nextRowActions = kept.length > 0 ? kept : undefined;
      }
      let nextDetailAction = block.detailAction;
      if (block.detailAction && !hasAction(block.detailAction)) {
        removed.add(block.detailAction);
        nextDetailAction = undefined;
      }
      nextBlocks.push({
        ...block,
        rowActions: nextRowActions,
        detailAction: nextDetailAction,
      });
      continue;
    }
    if (block.type === "form") {
      if (!hasAction(block.action)) {
        removed.add(block.action);
        continue;
      }
      nextBlocks.push(block);
      continue;
    }
    nextBlocks.push(block);
  }

  return {
    spec: { ...spec, blocks: nextBlocks },
    removedActions: [...removed],
    hasUndeclaredActions: removed.size > 0,
  };
}

/** Result of `automations.renderUi` / `automations.runUiAction`. `spec` for structured mode, `html` for sandbox mode. */
export const AutomationUiRenderResultSchema = z.object({
  runId: z.string().min(1),
  mode: AutomationUiModeSchema,
  spec: AutomationUiSpecSchema.optional(),
  html: z.string().optional(),
  initialData: z.unknown().optional(),
  telemetry: AutomationRunTelemetrySchema,
  durationMs: z.number().int().nonnegative(),
  error: z.string().nullable().optional(),
});
export type AutomationUiRenderResult = z.infer<typeof AutomationUiRenderResultSchema>;
