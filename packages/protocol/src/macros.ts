import { z } from "zod";
import { HubNPlusOneWarningSchema, MacroRunStatusSchema, MacroTriggerKindSchema } from "./hub";

/**
 * Deterministic Macros: small TypeScript programs that call MCP tools under a
 * hard budget, run manually / on webhooks / on cron, and optionally render a
 * UI — either a structured `MacroUiSpec` drawn by Helm's UI Kit, or a
 * sandboxed HTML document.
 */

/** Macro id: a lowercase slug, also its directory name in the macros repo. */
export const MacroIdSchema = z.string().regex(/^[a-z0-9][a-z0-9-_]{1,63}$/, "macro id must be a lowercase slug (2-64 chars)");
export type MacroId = z.infer<typeof MacroIdSchema>;

export const MacroKindSchema = z.enum(["headless", "ui"]);
export type MacroKind = z.infer<typeof MacroKindSchema>;

export const MacroScopeSchema = z.enum(["personal", "shared"]);
export type MacroScope = z.infer<typeof MacroScopeSchema>;

export const MacroUiModeSchema = z.enum(["structured", "sandbox"]);
export type MacroUiMode = z.infer<typeof MacroUiModeSchema>;

export const MacroWebhookDedupeSchema = z.enum(["per_user", "once_globally"]);
export type MacroWebhookDedupe = z.infer<typeof MacroWebhookDedupeSchema>;

export const MacroTriggerSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("manual") }),
  z.object({
    kind: z.literal("webhook"),
    /** Glob over hub event topics (e.g. `github.pull_request.*`). */
    topicPattern: z.string().min(1),
    dedupe: MacroWebhookDedupeSchema.default("per_user"),
  }),
  z.object({
    kind: z.literal("cron"),
    /** Standard 5-field cron expression. */
    expression: z.string().min(1),
    /** IANA timezone; defaults to the pod's local zone. */
    timezone: z.string().optional(),
  }),
]);
export type MacroTrigger = z.infer<typeof MacroTriggerSchema>;

/** Hard per-run limits; exceeding any ends the run with `budget_exceeded`. */
export const MacroBudgetSchema = z.object({
  maxMcpCalls: z.number().int().positive().default(20),
  maxCallsPerTool: z.number().int().positive().default(5),
  maxDurationMs: z.number().int().positive().default(30_000),
  maxRowsReturned: z.number().int().positive().default(5_000),
  /** Abort (instead of warn) when an N+1 pattern is detected. */
  blockOnNPlusOne: z.boolean().default(false),
});
export type MacroBudget = z.infer<typeof MacroBudgetSchema>;

const MacroManifestObject = z.object({
  id: MacroIdSchema,
  name: z.string().trim().min(1).max(120),
  description: z.string().default(""),
  kind: MacroKindSchema,
  scope: MacroScopeSchema.default("personal"),
  version: z.string().min(1).default("1.0.0"),
  enabled: z.boolean().default(true),
  triggers: z.array(MacroTriggerSchema).default([{ kind: "manual" }]),
  /** MCP server ids the macro needs; the runner refuses to start if any is missing. */
  requiredMcps: z.array(z.string().min(1)).default([]),
  budget: MacroBudgetSchema.prefault({}),
  /** Only meaningful for `kind: "ui"`; defaults to `structured` there. */
  uiMode: MacroUiModeSchema.optional(),
  entryFile: z.string().min(1).default("index.ts"),
  uiEntryFile: z.string().min(1).optional(),
  author: z.string().optional(),
  tags: z.array(z.string().min(1)).default([]),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});

/** `macro.json` in a macro's directory. */
export const MacroManifestSchema = MacroManifestObject.transform((m) =>
  m.kind === "ui" && m.uiMode === undefined ? { ...m, uiMode: "structured" as const } : m,
);
export type MacroManifest = z.output<typeof MacroManifestSchema>;
export type MacroManifestInput = z.input<typeof MacroManifestSchema>;

export const MacroSourceSchema = z.object({
  manifest: MacroManifestSchema,
  code: z.string(),
  uiCode: z.string().optional(),
  /** Path of the macro directory inside its git repo (read-only, set by the pod). */
  repoPath: z.string().optional(),
});
export type MacroSource = z.output<typeof MacroSourceSchema>;

export const MacroSummarySchema = z.object({
  manifest: MacroManifestSchema,
  lastRunAt: z.string().nullable(),
  lastRunStatus: z.string().nullable(),
  recentNPlusOneCount: z.number().int().nonnegative(),
  recentErrorCount: z.number().int().nonnegative(),
});
export type MacroSummary = z.output<typeof MacroSummarySchema>;

/** Key under an MCP request/response `_meta` that carries Helm's macro budget + telemetry convention. */
export const HELM_MCP_META_KEY = "helm";

/** Sent as `_meta.helm` on each MCP `tools/call` a macro makes, so servers can self-limit. */
export const MacroMcpRequestMetaSchema = z.object({
  macroId: z.string(),
  runId: z.string(),
  /** Calls left in the run's budget, including the current call. */
  remainingCalls: z.number().int().nonnegative().optional(),
  /** Rows the server may still return before the run is over budget. */
  remainingRows: z.number().int().nonnegative().optional(),
  /** Absolute deadline (epoch ms) for the whole run. */
  deadlineMs: z.number().int().nonnegative().optional(),
});
export type MacroMcpRequestMeta = z.infer<typeof MacroMcpRequestMetaSchema>;

/** Optional `_meta.helm` an MCP server returns to report backend cost for one call. */
export const MacroMcpResponseMetaSchema = z.object({
  /** Backend SQL / API queries executed to serve this call. */
  sqlCount: z.number().int().nonnegative().optional(),
  rowsReturned: z.number().int().nonnegative().optional(),
  durationMs: z.number().nonnegative().optional(),
  /** Server-detected N+1 (e.g. a per-row query inside a list resolver). */
  nPlusOne: z.object({ count: z.number().int().nonnegative(), message: z.string() }).optional(),
  warnings: z.array(z.string()).optional(),
});
export type MacroMcpResponseMeta = z.infer<typeof MacroMcpResponseMetaSchema>;

export const MacroLogLevelSchema = z.enum(["debug", "info", "warn", "error"]);
export type MacroLogLevel = z.infer<typeof MacroLogLevelSchema>;

export const MacroLogEntrySchema = z.object({
  ts: z.string(),
  level: MacroLogLevelSchema,
  message: z.string(),
});
export type MacroLogEntry = z.infer<typeof MacroLogEntrySchema>;

export const MacroRunTelemetrySchema = z.object({
  mcpCalls: z.number().int().nonnegative(),
  callsByTool: z.record(z.string(), z.number().int().nonnegative()),
  sqlCount: z.number().int().nonnegative(),
  rowsReturned: z.number().int().nonnegative(),
  nPlusOneWarnings: z.array(HubNPlusOneWarningSchema),
});
export type MacroRunTelemetry = z.infer<typeof MacroRunTelemetrySchema>;

/** Zeroed telemetry for a run that has not made any calls yet. */
export const emptyMacroRunTelemetry = (): MacroRunTelemetry => ({
  mcpCalls: 0,
  callsByTool: {},
  sqlCount: 0,
  rowsReturned: 0,
  nPlusOneWarnings: [],
});

export const MacroRunRecordSchema = z.object({
  runId: z.string().min(1),
  macroId: z.string().min(1),
  macroName: z.string(),
  triggerKind: MacroTriggerKindSchema,
  triggerEventId: z.string().nullable().optional(),
  status: MacroRunStatusSchema,
  startedAt: z.string(),
  finishedAt: z.string(),
  durationMs: z.number().int().nonnegative(),
  resultJson: z.unknown().optional(),
  logs: z.array(MacroLogEntrySchema),
  telemetry: MacroRunTelemetrySchema,
  error: z.string().nullable().optional(),
});
export type MacroRunRecord = z.infer<typeof MacroRunRecordSchema>;

// ---------------------------------------------------------------------------
// Structured UI Kit spec
// ---------------------------------------------------------------------------

export const MacroUiToneSchema = z.enum(["neutral", "accent", "ok", "warn", "danger"]);
export type MacroUiTone = z.infer<typeof MacroUiToneSchema>;

export const MacroUiConfirmSchema = z.object({
  title: z.string(),
  message: z.string(),
  confirmLabel: z.string().optional(),
});
export type MacroUiConfirm = z.infer<typeof MacroUiConfirmSchema>;

/** A button that invokes the macro's `onAction(action, payload)` handler. */
export const MacroUiActionDefSchema = z.object({
  id: z.string().min(1),
  label: z.string(),
  action: z.string().min(1),
  payload: z.record(z.string(), z.unknown()).optional(),
  tone: MacroUiToneSchema.optional(),
  confirm: MacroUiConfirmSchema.optional(),
});
export type MacroUiActionDef = z.infer<typeof MacroUiActionDefSchema>;

export const MacroUiFieldTypeSchema = z.enum(["text", "number", "select", "date", "boolean", "textarea"]);
export type MacroUiFieldType = z.infer<typeof MacroUiFieldTypeSchema>;

export const MacroUiFieldSchema = z.object({
  name: z.string().min(1),
  label: z.string(),
  type: MacroUiFieldTypeSchema,
  placeholder: z.string().optional(),
  required: z.boolean().optional(),
  defaultValue: z.unknown().optional(),
  options: z.array(z.object({ label: z.string(), value: z.string() })).optional(),
});
export type MacroUiField = z.infer<typeof MacroUiFieldSchema>;

export const MacroUiColumnKindSchema = z.enum(["text", "number", "badge", "date", "mono"]);
export type MacroUiColumnKind = z.infer<typeof MacroUiColumnKindSchema>;

export const MacroUiBlockSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("header"),
    title: z.string(),
    subtitle: z.string().optional(),
    badges: z.array(z.object({ label: z.string(), tone: MacroUiToneSchema.optional() })).optional(),
    actions: z.array(MacroUiActionDefSchema).optional(),
  }),
  z.object({
    type: z.literal("metrics"),
    items: z.array(
      z.object({
        label: z.string(),
        value: z.union([z.string(), z.number()]),
        delta: z.string().optional(),
        tone: MacroUiToneSchema.optional(),
      }),
    ),
  }),
  z.object({
    type: z.literal("filters"),
    fields: z.array(MacroUiFieldSchema),
    values: z.record(z.string(), z.unknown()).optional(),
    submitLabel: z.string().optional(),
  }),
  z.object({
    type: z.literal("table"),
    title: z.string().optional(),
    columns: z.array(z.object({ key: z.string(), label: z.string(), kind: MacroUiColumnKindSchema.optional() })),
    rows: z.array(z.record(z.string(), z.unknown())),
    rowIdKey: z.string().default("id"),
    pagination: z
      .object({
        page: z.number().int().nonnegative(),
        pageSize: z.number().int().positive(),
        total: z.number().int().nonnegative(),
      })
      .optional(),
    rowActions: z.array(MacroUiActionDefSchema).optional(),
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
    actions: z.array(MacroUiActionDefSchema).optional(),
  }),
  z.object({
    type: z.literal("form"),
    title: z.string().optional(),
    description: z.string().optional(),
    action: z.string().min(1),
    fields: z.array(MacroUiFieldSchema),
    submitLabel: z.string().optional(),
    confirm: MacroUiConfirmSchema.optional(),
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
    tone: MacroUiToneSchema,
    title: z.string().optional(),
    message: z.string(),
  }),
]);
export type MacroUiBlock = z.infer<typeof MacroUiBlockSchema>;
export type MacroUiBlockType = MacroUiBlock["type"];

export const MacroUiSpecSchema = z.object({
  title: z.string(),
  subtitle: z.string().optional(),
  blocks: z.array(MacroUiBlockSchema),
  refreshIntervalSec: z.number().int().positive().optional(),
  toast: z.object({ tone: MacroUiToneSchema.optional(), message: z.string() }).optional(),
});
export type MacroUiSpec = z.infer<typeof MacroUiSpecSchema>;

/** Result of `macros.renderUi` / `macros.runUiAction`. `spec` for structured mode, `html` for sandbox mode. */
export const MacroUiRenderResultSchema = z.object({
  runId: z.string().min(1),
  mode: MacroUiModeSchema,
  spec: MacroUiSpecSchema.optional(),
  html: z.string().optional(),
  initialData: z.unknown().optional(),
  telemetry: MacroRunTelemetrySchema,
  durationMs: z.number().int().nonnegative(),
  error: z.string().nullable().optional(),
});
export type MacroUiRenderResult = z.infer<typeof MacroUiRenderResultSchema>;
