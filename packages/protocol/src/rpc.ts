import { z } from "zod";
import {
  DictationConfig,
  DictationConfigPatch,
  DictationFinalizeInput,
  DictationHistoryEntry,
  DictationProvider,
  DictationStatus,
  DictationTranscribeInput,
  DictationTranscribeResult,
} from "./dictation";
import { ClipId, ClipPublishToHubInput, ClipRecord, ClipTranscribeInput, ClipUpdateInput } from "./clips";
import { ChatDebugInspectResultSchema, ChatDebugPublishResultSchema } from "./debug-chat";
import {
  HubCloudFolderStatusSchema,
  HubCloudPodSchema,
  HubCloudRegionInfoSchema,
  HubConfigPatchSchema,
  HubFleetSyncStatusSchema,
  HubIdentitySchema,
  HubMasterTemplateSchema,
  HubStatusSchema,
  HubTemplateApplyResultSchema,
  HubTemplateChecklistItemSchema,
  HubTemplateExportInputSchema,
  HubTemplateExportResultSchema,
  HubWebhookSourceCreateInputSchema,
  HubWebhookSourceSchema,
  HubWebhookSourceUpdateInputSchema,
  IssueKindSchema,
  IssueReportInputSchema,
  IssueReportSchema,
  IssueStatusSchema,
  AutomationRunStatusSchema,
} from "./hub";
import {
  AutomationIdSchema,
  AutomationKindSchema,
  AutomationManifestSchema,
  AutomationRunRecordSchema,
  AutomationScopeSchema,
  AutomationSourceSchema,
  AutomationSummarySchema,
  AutomationUiRenderResultSchema,
} from "./automations";
import { AppDocSchema, AppIdSchema } from "./apps";
import {
  StudioAppSummarySchema,
  StudioAskInputSchema,
  StudioAskTurnSchema,
  StudioChatInputSchema,
  StudioHistoryEntrySchema,
  StudioLiveActionInputSchema,
  StudioLiveActionResultSchema,
  StudioLivePageInputSchema,
  StudioLivePageResultSchema,
  StudioMetadataInputSchema,
  StudioMetadataResultSchema,
  StudioProposalSchema,
  StudioPublishResultSchema,
  StudioSaveInputSchema,
  StudioSaveResultSchema,
  StudioSuggestInputSchema,
} from "./studio";
import { ActivityListInput, ActivityListResult, ActivityRecordInput } from "./activity";
import { DiagnosticsResult } from "./diagnostics";
import { PodDiagnosticsBundle } from "./diag-log";
import { SecretRequest, SecretRequestStatus } from "./secret-requests";
import { MeshUpdateStatus, UpdateApplyInput, UpdateApplyResult, UpdateConfig } from "./updates";
import { SecretRequestCreatedEvent, SecretRequestResolvedEvent, UpdateClientCommandEvent, UpdateStatusEvent } from "./stream";
import { Attachment, Timestamp, ToolCall } from "./common";
import {
  AgentId,
  BlockId,
  ConnectorId,
  DecisionId,
  HubWebhookSourceId,
  MatterEdgeId,
  MatterId,
  MessageId,
  PodId,
  ProjectId,
  RuleId,
  RunId,
  TaskId,
  TaskKey,
  ThreadId,
  ThreadLinkId,
} from "./ids";
import {
  AgentRole,
  AgentRoleUpsertInput,
  AgentRun,
  AgentRunStatus,
  Thread,
  ThreadBulkAction,
  ThreadKind,
  ThreadMessage,
  MessageDelivery,
  ThreadStatus,
} from "./agents";
import { AcpAgentInfo, AcpPreset } from "./acp";
import { AcpModelsResult } from "./models";
import { ConnectorConfig, ConnectorStatus, EventRoutingRule, EventSource, InboundEvent, RoutingAction } from "./events";
import {
  Matter,
  MatterDetail,
  MatterEntityType,
  MatterAssociationInput,
  MatterSearchInput,
  MemoryEntityCount,
  MemoryEpisode,
  MemoryFact,
  MemoryProjectScope,
  MemoryScope,
  MemorySearchHit,
  MemorySearchInput,
  WorkingMemoryBlock,
} from "./memory";
import { Project, ProjectCreateInput, ProjectUpdateInput } from "./projects";
import { Skill, SkillId, SkillSlug, SkillUpsertInput } from "./skills";
import { BrowserCapability, BrowserTabInfo, PeerSyncProgress, PodNode, PodStatus } from "./mesh";
import { Allowance, DecisionRequest, DecisionResolution, DecisionStatus, QuietTimeConfig } from "./policy";
import { HabitId, HabitStance, HabitUpsertInput, UserHabit } from "./habits";
import { InternalModelConfig, InternalModelConfigPatch, InternalModelMode } from "./internal-model";
import { T3CodeConfig, T3CodeConfigPatch, T3CodeConnectInput, T3CodeStatus, T3CodeWatch } from "./t3-code";
import {
  GithubAuthMode,
  GithubAuthSource,
  GithubIntegrationConfig,
  GithubIntegrationConfigPatch,
  GithubIntegrationStatus,
} from "./github";
import {
  ThreadLink,
  ThreadLinkAttachInput,
  ThreadLinkListInput,
  ThreadLinkRemovedEvent,
  ThreadLinkUpdatedEvent,
  ThreadLinkUpdateInput,
} from "./thread-links";
import { DeviceTabSnapshot, PodBrowserTab, PodTabsSnapshot, WebApp, WebAppUpsertInput } from "./browser-workspace";
import { Breadcrumb, Task, TaskCreateInput, TaskDomain, TaskStatus, TaskUpdateInput } from "./work-graph";

/**
 * "UI = Agent": every capability the desktop/mobile UI has is exposed through
 * the same typed RPC surface agents call as tools. One method map, one stream.
 */
export const PROTOCOL_VERSION = 1;

const Page = z.object({
  limit: z.number().int().min(1).max(500).default(50),
  /** Opaque cursor returned as `nextCursor` by the previous page. */
  cursor: z.string().optional(),
});
const pageOut = <T extends z.ZodType>(item: T) =>
  z.object({ items: z.array(item), nextCursor: z.string().optional() });

const Empty = z.object({}).default({});

/** One `threads.search` hit: a thread matched by title and/or one of its messages (`messageId` + `snippet`). */
export const ThreadSearchHit = z.object({
  threadId: ThreadId,
  title: z.string(),
  kind: ThreadKind,
  roleId: AgentId.optional(),
  taskId: TaskId.optional(),
  projectId: ProjectId.optional(),
  /** Best (newest) matching message; absent for a title-only match. */
  messageId: MessageId.optional(),
  /** ~120-char excerpt centred on the match (secrets redacted). */
  snippet: z.string().optional(),
  updatedAt: Timestamp,
});
export type ThreadSearchHit = z.infer<typeof ThreadSearchHit>;
const Ok = z.object({ ok: z.literal(true) });

const method = <I extends z.ZodType, O extends z.ZodType>(input: I, output: O, description: string) => ({
  input,
  output,
  description,
});

export const RunDispatchInput = z.object({
  /** Legacy (multi-agent pods): ignored, every run is Helm's. */
  agent: z.string().optional(),
  threadId: z.string().optional(),
  taskId: z.string().optional(),
  content: z.string().optional(),
  title: z.string().optional(),
  targetPodId: PodId.optional(),
});

export const McpServerOAuthConfig = z.object({
  enabled: z.boolean().default(true),
  /** Scopes to request (default: the server's advertised `scopes_supported`). */
  scopes: z.array(z.string().trim().min(1)).default([]),
  /** Pre-registered client id; omitted → RFC 7591 dynamic client registration. */
  clientId: z.string().trim().min(1).optional(),
  clientName: z.string().trim().min(1).default("Helm"),
});
export type McpServerOAuthConfig = z.infer<typeof McpServerOAuthConfig>;

export const McpServerConfig = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,47}$/),
  name: z.string().default(""),
  transport: z.enum(["stdio", "http"]),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).default({}),
  url: z.url().optional(),
  headers: z.record(z.string(), z.string()).default({}),
  enabled: z.boolean().default(true),
  registeredBy: z.string().default("owner"),
  /**
   * Per-user OAuth 2.1 sign-in for HTTP servers (RFC 9728 discovery, RFC 8414 metadata, RFC 7591
   * dynamic client registration, PKCE S256). Tokens live in `<dataDir>/mcp-oauth-tokens.json`
   * (0600), never in this config.
   */
  oauth: McpServerOAuthConfig.optional(),
}).refine((config) => config.transport === "stdio" ? !!config.command : !!config.url, {
  message: "stdio servers need command; http servers need url",
});
export type McpServerConfig = z.infer<typeof McpServerConfig>;

/** Where an MCP server's OAuth sign-in stands (`disconnected` = no tokens yet). */
export const McpOAuthStateSchema = z.enum(["disconnected", "pending", "authorized", "expired", "error"]);
export type McpOAuthState = z.infer<typeof McpOAuthStateSchema>;

/** OAuth status for one MCP server. Never carries access / refresh tokens or client secrets. */
export const McpOAuthStatusSchema = z.object({
  serverId: z.string(),
  enabled: z.boolean(),
  state: McpOAuthStateSchema,
  scopes: z.array(z.string()),
  expiresAt: z.string().nullable(),
  hasRefreshToken: z.boolean(),
  /** Issuer of the authorization server that granted the tokens (or is being signed in to). */
  authorizationServer: z.string().nullable(),
  lastError: z.string().nullable(),
});
export type McpOAuthStatus = z.infer<typeof McpOAuthStatusSchema>;

const ImportCount = z.object({ imported: z.number().int(), skipped: z.number().int() });
const ImportReport = z.object({
  tasks: ImportCount.extend({ remappedKeys: z.array(z.object({ from: z.string(), to: z.string() })) }),
  messages: ImportCount.extend({ orphaned: z.number().int() }),
  breadcrumbs: ImportCount.extend({ orphaned: z.number().int() }),
  preferences: z.number().int(),
  statuses: z.partialRecord(TaskStatus, z.number().int()),
  maxKey: z.string().optional(),
});

/** Summary of a Muse / Helm v1 historical import (`importer.muse_bundle`). */
export const MuseImportSummary = z.object({
  tasksImported: z.number().int(),
  tasksSkipped: z.number().int(),
  messagesImported: z.number().int(),
  breadcrumbsImported: z.number().int(),
  /** Tier 1 episodes written (one per new or changed document). */
  episodesImported: z.number().int(),
  /** Tier 2 facts created (unchanged facts are not counted). */
  factsImported: z.number().int(),
  /** Tier 3 working-memory blocks created or changed. */
  workingBlocksUpdated: z.number().int(),
  /** Skills created or changed from `custom-skills/<name>/SKILL.md`. */
  skillsUpserted: z.number().int().default(0),
  /** Paths refused by the secret-file filter (contents never read). */
  skippedSecretFiles: z.array(z.string()),
  /** Documents already imported with identical content. */
  documentsUnchanged: z.number().int(),
  /** Facts retracted because a re-imported document no longer states them. */
  factsRetracted: z.number().int(),
  filesScanned: z.number().int(),
  /** Non-fatal problems (e.g. a `.sqlite` file that is not a Helm v1 board). */
  warnings: z.array(z.string()).default([]),
});
export type MuseImportSummary = z.infer<typeof MuseImportSummary>;

export const MuseBundleFile = z.object({ path: z.string().min(1), content: z.string() });
export type MuseBundleFile = z.infer<typeof MuseBundleFile>;

export const MeshPeerState = z.object({
  baseUrl: z.string(),
  podId: z.string().optional(),
  podName: z.string().optional(),
  lastOkAt: z.string().optional(),
  lastError: z.string().optional(),
  failures: z.number().int(),
  /** config: HELM_PEERS / --peers · manual: added from the UI / `helmd join` · heartbeat: learned from a peer · tailscale: discovered · hub: auto-paired via Helm Hub account. */
  source: z.enum(["config", "manual", "heartbeat", "tailscale", "hub"]),
});
export type MeshPeerState = z.infer<typeof MeshPeerState>;
export const MeshSyncStats = z.object({ pulled: z.number().int(), pushed: z.number().int() });
export type MeshSyncStats = z.infer<typeof MeshSyncStats>;

const optionalText = z.string().trim().min(1).optional();

/* ------------------------------ Slack workspace session ------------------------------ */

/** Where the pod's Slack workspace credentials came from. */
export const SlackSessionSource = z.enum(["browser", "bot", "manual"]);
export type SlackSessionSource = z.infer<typeof SlackSessionSource>;

/** A Slack workspace the pod can act in. Never carries a token or the `d` cookie. */
export const SlackWorkspaceSummary = z.object({
  teamId: z.string(),
  name: z.string().optional(),
  domain: z.string().optional(),
  url: z.string().optional(),
  /** Token family only (`xoxc` browser session, `xoxb` bot, `xoxp` user). */
  tokenType: z.enum(["xoxc", "xoxb", "xoxp"]).optional(),
});
export type SlackWorkspaceSummary = z.infer<typeof SlackWorkspaceSummary>;

/** One workspace in `slack.session.sync` (raw credentials: pod-local secret store only). */
export const SlackSessionWorkspaceInput = z.object({
  teamId: z.string().trim().min(1).max(64),
  name: z.string().trim().max(200).optional(),
  domain: z.string().trim().max(200).optional(),
  url: z.string().trim().max(500).optional(),
  token: z.string().trim().min(1).max(512),
});
export type SlackSessionWorkspaceInput = z.infer<typeof SlackSessionWorkspaceInput>;

export const SlackSessionSyncInput = z.object({
  /** Slack's `d` session cookie (`xoxd-…`); required for `xoxc-` browser tokens. */
  cookieD: z.string().trim().max(4096),
  workspaces: z.array(SlackSessionWorkspaceInput).min(1).max(50),
  source: z.enum(["browser", "manual"]).default("browser"),
});
export type SlackSessionSyncInput = z.input<typeof SlackSessionSyncInput>;

export const SlackSessionStatus = z.object({
  connected: z.boolean(),
  source: SlackSessionSource.optional(),
  cookiePresent: z.boolean(),
  updatedAt: z.string().optional(),
  workspaces: z.array(SlackWorkspaceSummary),
});
export type SlackSessionStatus = z.infer<typeof SlackSessionStatus>;

/** Owner-facing system operations backed by the daemon runtime. */
export const DaemonSystemMethods = {
  "system.diagnostics": method(Empty, DiagnosticsResult, "Check pod health and configuration."),
  "system.diagnostics_bundle": method(
    z.object({ limit: z.number().int().min(1).max(1_000).default(200) }).default({ limit: 200 }),
    PodDiagnosticsBundle,
    "This pod's runtime facts plus the newest redacted lines of its local rotating diagnostic log (helmd.jsonl).",
  ),
  "secrets.requests.list": method(z.object({ status: z.array(SecretRequestStatus).optional(), threadId: ThreadId.optional() }).default({}), z.object({ items: z.array(SecretRequest) }), "List pod-local secret input cards."),
  "secrets.requests.submit": method(z.object({ id: z.string().min(1), values: z.record(z.string(), z.string()) }), z.object({ request: SecretRequest }), "Submit values privately to a secret input card."),
  "secrets.requests.cancel": method(z.object({ id: z.string().min(1), reason: z.string().optional() }), z.object({ request: SecretRequest }), "Cancel a secret input card."),
  "board.dispatch": method(
    z.object({
      taskId: TaskId,
      body: z.string().optional(),
      /** Chosen by the client: repeating it answers with the first dispatch instead of starting another. Older pods ignore it. */
      requestId: z.string().min(1).max(64).optional(),
    }),
    z.object({
      task: Task,
      event: InboundEvent,
      matchedRuleId: RuleId.optional(),
      action: RoutingAction.optional(),
      threadId: ThreadId.optional(),
      runId: RunId.optional(),
    }),
    "Route a task from Work (the task board).",
  ),
  "system.update_status": method(Empty, MeshUpdateStatus, "Read installed versions and update status across the mesh."),
  "system.update_check": method(Empty, MeshUpdateStatus, "Check GitHub Releases and refresh pod update status."),
  "system.update_apply": method(UpdateApplyInput, UpdateApplyResult, "Start a verified release update."),
  "system.update_config": method(UpdateConfig.partial(), UpdateConfig, "Read or change synced update settings."),
  "browser.status": method(Empty, z.object({
    podId: PodId,
    capabilities: z.array(BrowserCapability),
    chrome: z.object({
      connected: z.boolean(),
      sessions: z.array(z.object({
        id: z.string(),
        browser: z.string().optional(),
        extensionVersion: z.string().optional(),
        profileLabel: z.string().optional(),
        tabs: z.number().int(),
      })),
      delegatedTabs: z.number().int(),
    }),
    tabs: z.array(BrowserTabInfo.extend({ sessionId: z.string(), paused: z.boolean() })),
    managed: z.object({ available: z.boolean(), running: z.boolean() }),
    peers: z.array(z.object({ podId: z.string(), baseUrl: z.string(), browsers: z.array(BrowserCapability) })),
  }), "Browser capabilities and delegated tabs."),
  "browser.stop_all": method(z.object({ reason: z.string().optional() }).default({}), Ok, "Emergency stop: revoke all delegations."),
  "browser.pairing": method(Empty, z.object({ token: z.string(), endpoint: z.string() }), "Chrome companion pairing token and endpoint (owner only)."),
  "browser.apps.list": method(Empty, z.object({ apps: z.array(WebApp) }), "List pinned sidebar Web Apps (synced across pods)."),
  "browser.apps.upsert": method(
    z.object({ app: WebAppUpsertInput }),
    z.object({ app: WebApp, apps: z.array(WebApp) }),
    "Create or update a sidebar Web App.",
  ),
  "browser.apps.delete": method(
    z.object({ id: z.string().min(1) }),
    z.object({ ok: z.boolean(), apps: z.array(WebApp) }),
    "Remove a sidebar Web App.",
  ),
  "browser.tabs.list": method(
    Empty,
    z.object({
      tabs: z.array(PodBrowserTab),
      available: z.boolean(),
      running: z.boolean(),
      binaryPath: z.string().optional(),
      engine: z.string().optional(),
      error: z.string().optional(),
    }),
    "List live tabs in the pod-hosted Chromium browser.",
  ),
  "browser.tabs.open": method(
    z.object({
      url: optionalText,
      appId: optionalText,
      pinned: z.boolean().optional(),
      activate: z.boolean().default(true),
    }).default({ activate: true }),
    z.object({ tab: PodBrowserTab, tabs: z.array(PodBrowserTab) }),
    "Open a new tab (or open/focus a configured Web App's tab) in the pod-hosted Chromium browser.",
  ),
  "browser.tabs.close": method(
    z.object({ tabId: z.number().int().nonnegative() }),
    z.object({ ok: z.boolean(), tabs: z.array(PodBrowserTab) }),
    "Close a tab in the pod-hosted Chromium browser.",
  ),
  "browser.tabs.update": method(
    z.object({
      tabId: z.number().int().nonnegative(),
      pinned: z.boolean().optional(),
      active: z.boolean().optional(),
      paused: z.boolean().optional(),
    }),
    z.object({ tab: PodBrowserTab, tabs: z.array(PodBrowserTab) }),
    "Update tab state (pin/unpin, activate, or pause/resume agent takeover).",
  ),
  "browser.tabs.navigate": method(
    z.object({
      tabId: z.number().int().nonnegative(),
      url: optionalText,
      action: z.enum(["back", "forward", "reload"]).optional(),
    }),
    z.object({ tab: PodBrowserTab }),
    "Navigate a pod browser tab to a URL or trigger back/forward/reload.",
  ),
  "browser.mesh_tabs.publish": method(
    z.object({ tabs: z.array(DeviceTabSnapshot).max(200) }),
    z.object({ ok: z.literal(true), snapshot: PodTabsSnapshot }),
    "Publish this pod's current open browser/site tab URLs to the mesh (URL-only, no cookies or sessions).",
  ),
  "browser.mesh_tabs.list": method(
    z.object({ includeSelf: z.boolean().default(false) }).default({ includeSelf: false }),
    z.object({ selfPodId: PodId, pods: z.array(PodTabsSnapshot) }),
    "List recent open tab URLs published by pods in the mesh.",
  ),
  "mcp.servers.list": method(Empty, z.object({ servers: z.array(McpServerConfig) }), "Registered MCP servers."),
  "mcp.servers.register": method(McpServerConfig, z.object({ server: McpServerConfig }), "Register a stdio or HTTP MCP server."),
  "mcp.servers.remove": method(z.object({ id: z.string().min(1) }), z.object({ ok: z.boolean() }), "Remove an MCP server."),
  "mcp.oauth.start": method(
    z.object({ serverId: z.string().min(1), scopes: z.array(z.string().trim().min(1)).optional() }),
    z.object({ authorizeUrl: z.url(), state: z.string(), redirectUri: z.string(), expiresAt: z.string() }),
    "Start OAuth 2.1 sign-in for an HTTP MCP server: discovers its authorization server, registers a client if needed, and returns the URL to open in a browser.",
  ),
  "mcp.oauth.status": method(
    z.object({ serverId: z.string().min(1).optional() }).default({}),
    z.object({ statuses: z.array(McpOAuthStatusSchema) }),
    "OAuth sign-in status for MCP servers (never returns tokens).",
  ),
  "mcp.oauth.refresh": method(z.object({ serverId: z.string().min(1) }), z.object({ status: McpOAuthStatusSchema }),
    "Refresh an MCP server's OAuth access token now."),
  "mcp.oauth.disconnect": method(z.object({ serverId: z.string().min(1) }), Ok,
    "Sign out of an MCP server: revoke (best effort) and delete its OAuth tokens and registered client."),
  "secrets.list": method(Empty, z.object({ names: z.array(z.string()) }), "Names of local secrets (never values)."),
  "secrets.set": method(z.object({ name: z.string().regex(/^[\w./-]+$/), value: z.string().min(1) }), z.object({ ref: z.string() }),
    "Store a local secret (referenced as secret:<name>)."),
  "secrets.delete": method(z.object({ name: z.string().regex(/^[\w./-]+$/) }), z.object({ deleted: z.boolean() }), "Delete a local secret."),
  "agents.internal_model.get": method(Empty, z.object({
    config: InternalModelConfig,
    /** Which internal backends this pod can run right now (`codex` on PATH, ACP launch configured, cloud credential / Hub proxy). */
    available: z.object({ codex: z.boolean(), acp: z.boolean(), cloud: z.boolean() }),
    /** The backend `AgentRuntime.complete()` would use now (after fallback), if any. */
    effective: InternalModelMode.optional(),
  }), "Helm's internal / background model (Memory Writer, chat titles, Studio) and backend availability on this pod."),
  "agents.internal_model.set": method(z.object({ config: InternalModelConfigPatch }), z.object({ config: InternalModelConfig }),
    "Change the internal model (merged into the synced `agents.internalModel` setting)."),
  "run.dispatch": method(
    z.object({
      agent: z.string().optional(),
      threadId: z.string().optional(),
      taskId: z.string().optional(),
      content: z.string().optional(),
      attachments: z.array(Attachment).optional(),
      title: z.string().optional(),
      targetPodId: PodId.optional(),
      /** The new message's id, as in `threads.send`. */
      messageId: MessageId.optional(),
    }),
    z.object({ runId: RunId, threadId: z.string(), messageId: z.string().optional() }),
    "Start a Helm run: post `content` and / or `attachments` to a thread (or Helm's main chat / a new task side chat) and wake it. With neither it re-wakes the thread, unless a run is already queued or running there. `agent` is legacy and ignored.",
  ),
  "runs.get": method(z.object({ runId: RunId }), z.object({ run: AgentRun }), "Fetch one run."),
  "cli.list": method(Empty, z.object({
    clis: z.array(z.object({ name: z.string(), path: z.string(), description: z.string(), custom: z.boolean() })),
  }), "Discovered and registered CLIs."),
  "importer.helm_v1": method(
    z.union([z.object({ path: z.string().min(1) }), z.object({ data: z.record(z.string(), z.unknown()) })]),
    z.object({ report: ImportReport }),
    "Import a Helm v1 export from JSON or a daemon-local SQLite path.",
  ),
  "importer.muse_bundle": method(
    z.union([
      z.object({ dirPath: z.string().min(1) }),
      z.object({
        bundle: z.object({
          files: z.array(MuseBundleFile).default([]),
          /** A Helm v1 / Muse task-board export (`{ tasks, messages, events, users }`). */
          tasks: z.record(z.string(), z.unknown()).optional(),
        }),
      }),
    ]),
    MuseImportSummary,
    "Import Muse / Helm v1 history idempotently: task board, living guides (MEMORY.md, AGENTS.md, custom-skills/*/SKILL.md, ...) and memory/ notes into all three memory tiers. Secret-looking files are refused.",
  ),
  "acp.discover": method(z.object({ refresh: z.boolean().default(false) }).default({ refresh: false }),
    z.object({ agents: z.array(AcpAgentInfo) }), "ACP agent harnesses detected on this pod (PATH, known locations, npx)."),
  "acp.models": method(
    z.object({ preset: AcpPreset, command: z.string().min(1).optional(), args: z.array(z.string()).optional(), refresh: z.boolean().optional() }),
    AcpModelsResult,
    "Models and reasoning efforts a local ACP harness offers (probed with a bare session, cached for 10 minutes; `refresh` re-probes).",
  ),
  "mesh.status": method(Empty, z.object({
    podId: PodId,
    podName: z.string(),
    advertiseUrl: z.string(),
    mode: z.enum(["standalone", "mesh"]),
    anchorPodId: z.string().optional(),
    isAnchor: z.boolean(),
    peers: z.array(MeshPeerState),
    pods: z.array(PodNode),
  }), "Mesh mode, peers, anchor."),
  "mesh.sync": method(Empty, z.object({
    results: z.record(z.string(), z.union([MeshSyncStats, z.object({ error: z.string() })])),
  }), "Sync with all peers now."),
  "mesh.join_info": method(Empty, z.object({
    podId: PodId,
    podName: z.string(),
    advertiseUrl: z.string(),
    /** False when the advertised URL is loopback-only, so other machines cannot reach it. */
    reachable: z.boolean(),
    warning: z.string().optional(),
    meshToken: z.string(),
    joinCode: z.string(),
    peers: z.array(MeshPeerState),
  }), "This pod's join code (`helm-mesh:...`) and advertised URL, for pairing another pod."),
  "mesh.add_peer": method(
    z.object({ joinCode: optionalText, url: optionalText, meshToken: optionalText })
      .refine((p) => !!(p.joinCode || p.url), { message: "Provide a join code or a pod URL." }),
    z.object({
      ok: z.literal(true),
      peerUrl: z.string(),
      podId: z.string().optional(),
      podName: z.string().optional(),
      meshTokenChanged: z.boolean(),
      /** Ops moved so far (all of them unless `syncing`). */
      syncedOps: MeshSyncStats,
      /** The initial backfill is still running in the background; follow `mesh.sync.progress`. */
      syncing: z.boolean().default(false),
      pods: z.array(PodNode),
    }),
    "Pair with a pod live: adopt its mesh token, heartbeat, start the (chunked) backfill both ways, and remember it across restarts. Returns once the backfill finishes or after a short wait, whichever is first.",
  ),
  "mesh.sync_status": method(Empty, z.object({
    /** Some peer sync is in flight. */
    active: z.boolean(),
    /** Combined progress of the in-flight syncs, when their totals are known. */
    overallPercent: z.number().min(0).max(100).optional(),
    peers: z.array(PeerSyncProgress),
  }), "Live per-peer op-log sync progress (backfills, pushes, errors)."),
  "mesh.remove_peer": method(
    z.object({ url: optionalText, podId: optionalText }).refine((p) => !!(p.url || p.podId), { message: "Provide a peer url or podId." }),
    z.object({ ok: z.literal(true), removed: z.array(z.string()), peers: z.array(MeshPeerState), pods: z.array(PodNode) }),
    "Forget a peer pod (live and persisted).",
  ),
  "integrations.t3_code.get": method(
    z.object({ refresh: z.boolean().default(false) }).default({ refresh: false }),
    z.object({ config: T3CodeConfig, status: T3CodeStatus }),
    "Read the T3 Code (MCP) integration settings and the live MCP connection status (projects, linked machines).",
  ),
  "integrations.t3_code.set": method(
    z.object({ config: T3CodeConfigPatch }),
    z.object({ config: T3CodeConfig, status: T3CodeStatus }),
    "Update the T3 Code (MCP) integration settings (disabled by default).",
  ),
  "integrations.t3_code.connect": method(
    T3CodeConnectInput,
    z.object({ config: T3CodeConfig, status: T3CodeStatus, server: McpServerConfig }),
    "Adopt a registered T3 Code MCP server, or register/update an HTTP one (optional bearer token or OAuth), and enable T3 Code on it.",
  ),
  "integrations.t3_code.watches.list": method(
    z.object({
      helmThreadId: ThreadId.optional(),
      taskId: TaskId.optional(),
      activeOnly: z.boolean().default(false),
      limit: z.number().int().min(1).max(200).default(100),
    }).optional().default({ activeOnly: false, limit: 100 }),
    z.object({ items: z.array(T3CodeWatch) }),
    "List T3 Code threads linked to Helm threads / tasks: every actively watched run plus the latest settled status per T3 thread.",
  ),
  "integrations.github.get": method(
    z.object({ refresh: z.boolean().default(false) }).default({ refresh: false }),
    z.object({ config: GithubIntegrationConfig, status: GithubIntegrationStatus }),
    "Read the GitHub PR integration settings and live connection/watcher status.",
  ),
  "integrations.github.set": method(
    z.object({
      config: GithubIntegrationConfigPatch,
      /** Optional write-only PAT saved to the pod's local secret store (`null` clears the stored PAT). */
      pat: z.string().trim().min(1).nullish(),
    }),
    z.object({ config: GithubIntegrationConfig, status: GithubIntegrationStatus }),
    "Update the GitHub PR integration settings (and optionally store/clear a local PAT).",
  ),
  "integrations.github.test": method(
    z.object({
      pat: z.string().trim().min(1).optional(),
      authMode: GithubAuthMode.optional(),
    }).default({}),
    z.object({
      ok: z.boolean(),
      authSource: GithubAuthSource.default("none"),
      login: z.string().optional(),
      error: z.string().optional(),
    }),
    "Verify GitHub API authentication (PAT, environment token, or local `gh` CLI) and return the authenticated login.",
  ),
  "integrations.github.poll": method(
    z.object({ linkId: ThreadLinkId.optional() }).default({}),
    z.object({
      checked: z.number().int().nonnegative(),
      delivered: z.number().int().nonnegative(),
      status: GithubIntegrationStatus.optional(),
    }),
    "Trigger an immediate GitHub PR poll across all watched `github_pr` links (or one specific link).",
  ),
  "slack.session.sync": method(
    SlackSessionSyncInput,
    z.object({ ok: z.literal(true), workspaces: z.array(SlackWorkspaceSummary), updatedAt: z.string() }),
    "Store the owner's signed-in Slack session (xoxc tokens + d cookie) in the pod-local secret store for Helm's native Slack tools.",
  ),
  "slack.session.status": method(Empty, SlackSessionStatus, "Non-secret Slack workspace session status (never returns tokens or cookies)."),
  "slack.session.test": method(
    z.object({ workspace: optionalText }).default({}),
    z.object({
      ok: z.boolean(),
      results: z.array(z.object({
        teamId: z.string(),
        name: z.string().optional(),
        ok: z.boolean(),
        user: z.string().optional(),
        userId: z.string().optional(),
        error: z.string().optional(),
      })),
    }),
    "Call Slack auth.test for each synced workspace (or one).",
  ),
  "slack.session.clear": method(Empty, Ok, "Forget the stored Slack browser session."),
  "dictation.get": method(
    z.object({}).default({}),
    z.object({
      config: DictationConfig,
      status: DictationStatus,
      history: z.array(DictationHistoryEntry),
    }),
    "Read Helm Dictation (voice-to-text) settings, detected provider availability, and recent history.",
  ),
  "dictation.set": method(
    z.object({ config: DictationConfigPatch }),
    z.object({ config: DictationConfig, status: DictationStatus }),
    "Update Helm Dictation settings.",
  ),
  "dictation.transcribe": method(
    DictationTranscribeInput,
    DictationTranscribeResult,
    "Transcribe recorded audio and optionally apply Wispr-Flow-style cleanup, dictionary terms, and snippets.",
  ),
  "dictation.finalize": method(
    DictationFinalizeInput,
    DictationTranscribeResult,
    "Finalize a transcript assembled from pre-transcribed chunks: apply snippets, polish unless already polished, and record history.",
  ),
  "dictation.prewarm": method(
    Empty,
    Ok,
    "Pre-warm the TLS/HTTP connection to the active cloud dictation provider (throttled, best-effort).",
  ),
  "dictation.retry": method(
    z.object({
      id: z.string().min(1),
      rawOnly: z.boolean().optional(),
      provider: DictationProvider.optional(),
    }),
    DictationTranscribeResult,
    "Retry transcribing a previously saved or failed dictation from its spooled audio file on disk.",
  ),
  "dictation.history.clear": method(
    z.object({}).default({}),
    z.object({ ok: z.literal(true) }),
    "Clear saved dictation history.",
  ),
  "clips.list": method(
    z.object({}).default({}),
    z.object({ clips: z.array(ClipRecord) }),
    "List recorded Helm Clips stored on this pod.",
  ),
  "clips.get": method(
    z.object({ id: ClipId }),
    z.object({ clip: ClipRecord }),
    "Read metadata, transcript, summary, and watch URLs for a single Clip.",
  ),
  "clips.update": method(
    ClipUpdateInput,
    z.object({ clip: ClipRecord }),
    "Update a Clip's title, trim markers, transcript, or summary.",
  ),
  "clips.delete": method(
    z.object({ id: ClipId }),
    z.object({ deleted: z.boolean() }),
    "Delete a recorded Clip and its media files from this pod.",
  ),
  "clips.transcribe": method(
    ClipTranscribeInput,
    z.object({ clip: ClipRecord }),
    "Transcribe a recorded Clip's audio using Helm's configured speech-to-text provider.",
  ),
  "clips.summarize": method(
    z.object({ id: ClipId }),
    z.object({ clip: ClipRecord }),
    "Generate a title, summary, and action items from a Clip's transcript.",
  ),
  "clips.publishToHub": method(
    ClipPublishToHubInput,
    z.object({ clip: ClipRecord }),
    "Upload a pod-stored Clip to the connected Helm Hub and return its shareable Hub watch URL (pod copy is kept).",
  ),
  "debug.inspectChat": method(
    z.object({ ref: z.string().trim().min(1).max(512) }),
    ChatDebugInspectResultSchema,
    "Redacted debug snapshot + Markdown report of one chat: `helm://chat/thread/<id>`, `helm://chat/studio/<appId>`, a thread id, or a Studio App id.",
  ),
  "debug.publishChat": method(
    z.object({ ref: z.string().trim().min(1).max(512) }),
    ChatDebugPublishResultSchema,
    "Upload a chat's redacted debug snapshot to the connected Helm Hub and return its shareable `/d/<token>` links.",
  ),
  "hub.status": method(Empty, HubStatusSchema, "Read Helm Hub connection status, identity, and settings."),
  "hub.configure": method(
    z.object({ config: HubConfigPatchSchema }),
    HubStatusSchema,
    "Update Helm Hub settings (URL, API key reference, proxying, polling limits).",
  ),
  "hub.test": method(
    z.object({ config: HubConfigPatchSchema.optional() }).default({}),
    z.object({
      ok: z.boolean(),
      identity: HubIdentitySchema.nullable(),
      latencyMs: z.number().int().nonnegative().optional(),
      error: z.string().optional(),
    }),
    "Verify the Helm Hub connection (optionally with unsaved settings) without modifying saved settings.",
  ),
  "hub.syncNow": method(
    Empty,
    z.object({ status: HubStatusSchema, eventsProcessed: z.number().int().nonnegative() }),
    "Immediately sync identity and automations with Helm Hub and poll queued events.",
  ),
  "hub.template.get": method(
    Empty,
    z.object({
      template: HubMasterTemplateSchema.nullable(),
      appliedVersion: z.string().nullable(),
      checklist: z.array(HubTemplateChecklistItemSchema),
      error: z.string().nullable().optional(),
    }),
    "Fetch the org's Master Template from Helm Hub with this pod's live onboarding checklist.",
  ),
  "hub.template.apply": method(
    z.object({ dryRun: z.boolean().optional() }).default({}),
    z.object({ result: HubTemplateApplyResultSchema }),
    "Apply (or preview with dryRun) the Hub Master Template: adds missing web apps, agents, routing rules, MCP servers, memory and dictation vocabulary without overwriting user changes.",
  ),
  "hub.template.export": method(
    HubTemplateExportInputSchema.default({}),
    HubTemplateExportResultSchema,
    "Snapshot this pod (web apps, custom agents, routing rules, MCP servers, memory, dictation, Hub proxy flags) into a schema-valid Master Template. Raw credentials are never exported: they become per-teammate requiredSecrets prompts.",
  ),
  "hub.template.publish": method(
    z.object({ template: HubMasterTemplateSchema }),
    z.object({ template: HubMasterTemplateSchema }),
    "Publish a Master Template to Helm Hub (`PUT /api/admin/template`; Hub admins only) and return the stored template.",
  ),
  "hub.webhooks.list": method(
    Empty,
    z.object({ sources: z.array(HubWebhookSourceSchema) }),
    "List configured webhook ingress sources hosted on the connected Helm Hub.",
  ),
  "hub.webhooks.create": method(
    HubWebhookSourceCreateInputSchema,
    z.object({
      source: HubWebhookSourceSchema,
      /** Returned once on creation when a secret was generated or supplied. */
      secret: z.string().optional(),
    }),
    "Create a durable GitHub, Slack, or generic webhook ingress source on Helm Hub.",
  ),
  "hub.webhooks.update": method(
    HubWebhookSourceUpdateInputSchema,
    z.object({ source: HubWebhookSourceSchema }),
    "Update a Helm Hub webhook ingress source (enable/disable, rotate secret, change topic or link extraction).",
  ),
  "hub.webhooks.delete": method(
    z.object({ id: HubWebhookSourceId }),
    z.object({ deleted: z.boolean() }),
    "Delete a Helm Hub webhook ingress source.",
  ),
  "hub.cloud.status": method(
    Empty,
    z.object({
      pod: HubCloudPodSchema.nullable(),
      regions: z.array(HubCloudRegionInfoSchema),
      preferredRegion: z.string().nullable(),
      error: z.string().optional(),
    }),
    "Read this user's AWS Cloud Pod status and available regions from Helm Hub.",
  ),
  "hub.cloud.ensure": method(
    z.object({
      region: z.string().trim().min(1).optional(),
      timezone: z.string().trim().min(1).optional(),
    }).default({}),
    z.object({
      pod: HubCloudPodSchema,
      provisioned: z.boolean(),
    }),
    "Ensure this user has a running Cloud Pod on the nearest AWS region (auto-provisions on first call).",
  ),
  "hub.cloud.restart": method(
    Empty,
    z.object({ pod: HubCloudPodSchema }),
    "Restart this user's Cloud Pod container via Helm Hub.",
  ),
  "hub.files.status": method(
    Empty,
    HubCloudFolderStatusSchema,
    "Read the local ~/Helm/Cloud folder and Hub data sync relay status.",
  ),
  "hub.sync.fleetStatus": method(
    Empty,
    HubFleetSyncStatusSchema,
    "Read fleet-wide live upload/download transfers and 20 GB storage quota usage from Helm Hub.",
  ),
  "hub.files.syncNow": method(
    Empty,
    z.object({
      ok: z.literal(true),
      opLog: z.object({ pulled: z.number().int().nonnegative(), pushed: z.number().int().nonnegative() }),
      secrets: z.object({ merged: z.boolean(), applied: z.number().int().nonnegative(), deleted: z.number().int().nonnegative() }),
      attachments: z.object({ uploaded: z.number().int().nonnegative(), downloaded: z.number().int().nonnegative() }),
      files: z.object({
        uploaded: z.number().int().nonnegative(),
        downloaded: z.number().int().nonnegative(),
        deleted: z.number().int().nonnegative(),
        conflicts: z.number().int().nonnegative(),
      }),
      status: HubCloudFolderStatusSchema,
    }),
    "Run an immediate full Hub sync (OpLog, encrypted secrets, chat attachments, and ~/Helm/Cloud workspace files).",
  ),
  "issues.list": method(
    z.object({
      status: z.array(IssueStatusSchema).optional(),
      kind: IssueKindSchema.optional(),
      automationId: z.string().optional(),
      limit: z.number().int().min(1).max(500).default(100),
    }).default({ limit: 100 }),
    z.object({ items: z.array(IssueReportSchema) }),
    "List issue reports filed from this pod, newest first.",
  ),
  "issues.create": method(
    IssueReportInputSchema,
    z.object({ issue: IssueReportSchema }),
    "File an issue report (N+1 backend, slow tool, automation bug, ...) and queue it for Helm Hub.",
  ),
  "issues.updateStatus": method(
    z.object({ id: z.string().min(1), status: IssueStatusSchema }),
    z.object({ issue: IssueReportSchema }),
    "Change an issue report's status.",
  ),
  "automations.list": method(
    z.object({ scope: AutomationScopeSchema.optional(), kind: AutomationKindSchema.optional() }).default({}),
    z.object({ items: z.array(AutomationSummarySchema) }),
    "List personal and shared Apps (kind ui) and Automations (kind headless) with recent run health.",
  ),
  "automations.get": method(
    z.object({ id: AutomationIdSchema }),
    z.object({ source: AutomationSourceSchema, summary: AutomationSummarySchema }),
    "Read an automation's manifest, source code, and recent run health.",
  ),
  "automations.save": method(
    AutomationSourceSchema.omit({ repoPath: true }),
    z.object({ source: AutomationSourceSchema }),
    "Create or update an automation's manifest and code in the personal automations repo.",
  ),
  "automations.delete": method(
    z.object({ id: AutomationIdSchema }),
    z.object({ deleted: z.boolean() }),
    "Delete a personal automation.",
  ),
  "automations.toggle": method(
    z.object({ id: AutomationIdSchema, enabled: z.boolean() }),
    z.object({ manifest: AutomationManifestSchema }),
    "Enable or disable an automation's triggers.",
  ),
  "automations.run": method(
    z.object({ id: AutomationIdSchema, input: z.record(z.string(), z.unknown()).optional() }),
    z.object({ run: AutomationRunRecordSchema }),
    "Run an automation manually under its budget and return the run record.",
  ),
  "automations.renderUi": method(
    z.object({ id: AutomationIdSchema, params: z.record(z.string(), z.unknown()).optional() }),
    AutomationUiRenderResultSchema,
    "Render an App (kind ui): a structured UI Kit spec or sandboxed HTML.",
  ),
  "automations.runUiAction": method(
    z.object({
      id: AutomationIdSchema,
      action: z.string().min(1),
      payload: z.record(z.string(), z.unknown()).optional(),
      params: z.record(z.string(), z.unknown()).optional(),
    }),
    AutomationUiRenderResultSchema,
    "Invoke an App action (button, form, row action) and return the re-rendered UI.",
  ),
  "automations.runs": method(
    z.object({
      automationId: AutomationIdSchema.optional(),
      status: AutomationRunStatusSchema.optional(),
      limit: z.number().int().min(1).max(500).default(50),
    }).default({ limit: 50 }),
    z.object({ items: z.array(AutomationRunRecordSchema) }),
    "List recent automation runs with logs and telemetry, newest first.",
  ),
  "automations.publish": method(
    z.object({ id: AutomationIdSchema, message: z.string().trim().min(1).optional() }),
    z.object({ manifest: AutomationManifestSchema, commitSha: z.string().optional() }),
    "Publish a personal automation to the org's shared automations repo via Helm Hub.",
  ),
  "studio.list": method(
    Empty,
    z.object({ items: z.array(StudioAppSummarySchema) }),
    "List this person's Studio Apps with draft and published revisions.",
  ),
  "studio.get": method(
    z.object({ appId: AppIdSchema }),
    z.object({ summary: StudioAppSummarySchema, draft: AppDocSchema, published: AppDocSchema.nullable() }),
    "Read an App's current draft and its local published copy (null until first publish).",
  ),
  "studio.create": method(
    z.object({ name: z.string().trim().min(1).max(120), description: z.string().max(500).optional() }),
    z.object({ summary: StudioAppSummarySchema, draft: AppDocSchema }),
    "Create a blank App (one empty Home page) as draft revision 0.",
  ),
  "studio.save": method(
    StudioSaveInputSchema,
    StudioSaveResultSchema,
    "Apply typed edit ops to an App draft. Rejected when baseRevision is not the current draft revision (returns the current draft to replay onto) or when the result has error issues.",
  ),
  "studio.publish": method(
    z.object({ appId: AppIdSchema, revision: z.number().int().nonnegative() }),
    StudioPublishResultSchema,
    "Promote the current draft revision to the local published copy that Live runs. Blocked by incomplete or unsafe configuration; lists disconnected pages.",
  ),
  "studio.history": method(
    z.object({ appId: AppIdSchema, limit: z.number().int().min(1).max(500).default(50) }),
    z.object({ items: z.array(StudioHistoryEntrySchema) }),
    "List an App's draft saves, restores and publishes, newest first.",
  ),
  "studio.restore": method(
    z.object({ appId: AppIdSchema, revision: z.number().int().nonnegative(), baseRevision: z.number().int().nonnegative() }),
    StudioSaveResultSchema,
    "Undo / History: save the content of an earlier revision as a new draft revision (optimistic baseRevision check).",
  ),
  "studio.delete": method(
    z.object({ appId: AppIdSchema }),
    z.object({ deleted: z.boolean() }),
    "Delete an App with its drafts, published copy and history.",
  ),
  "studio.metadata": method(
    StudioMetadataInputSchema,
    StudioMetadataResultSchema,
    "Explicit field discovery for one MCP connection: tools/list plus the connection's metadata tool. Returns metadata only, never rows.",
  ),
  "studio.live.page": method(
    StudioLivePageInputSchema,
    StudioLivePageResultSchema,
    "Run one page of an App's published copy with the viewer's own MCP identity: a fixed number of batched read calls, one-based paging with hasMore.",
  ),
  "studio.live.action": method(
    StudioLiveActionInputSchema,
    StudioLiveActionResultSchema,
    "Run a confirmed table batch action from the published copy: one call with the selected ids (max 100), arguments resolved from the App, never from the client.",
  ),
  "studio.ask": method(
    StudioAskInputSchema,
    z.object({ turn: StudioAskTurnSchema }),
    "Enqueue a scoped edit in helmd. Valid edits automatically save a new draft revision.",
  ),
  "studio.chat": method(
    StudioChatInputSchema,
    z.object({ items: z.array(StudioAskTurnSchema), revision: z.number().int().nonnegative() }),
    "Read saved Ask turns in order, optionally for one anchor, and the current draft revision.",
  ),
  "studio.suggest": method(
    StudioSuggestInputSchema,
    z.object({ proposal: StudioProposalSchema }),
    "Ask the optional assistant for an edit proposal scoped to an App, page or component. Returns ops and a summary; nothing applies until the author saves them.",
  ),
  "activity.record": method(
    ActivityRecordInput,
    z.object({ ok: z.literal(true), recorded: z.number().int().nonnegative() }),
    "Record a batch of Helm navigation visits (and the owner's current view) for agent context. Pod-local; URLs are sanitized.",
  ),
  "activity.list": method(
    ActivityListInput.default({ limit: 25, kind: "all" }),
    ActivityListResult,
    "What the owner is looking at now plus their recent navigation across Helm (Web Apps, Browser tabs, tasks in Work, threads, Automations, Clips, …), newest first.",
  ),
  "activity.clear": method(
    z.object({}).default({}),
    z.object({ ok: z.literal(true), cleared: z.number().int().nonnegative() }),
    "Delete all recorded navigation history and the current-view snapshot on this pod.",
  ),
};
export type DaemonSystemMethod = keyof typeof DaemonSystemMethods;
export type DaemonSystemInput<M extends DaemonSystemMethod> = z.input<(typeof DaemonSystemMethods)[M]["input"]>;
export type DaemonSystemOutput<M extends DaemonSystemMethod> = z.output<(typeof DaemonSystemMethods)[M]["output"]>;

/** Cut each tool call's input, output and error to this many characters (`previewToolCall`). Omit for full values. */
const ToolPreviewChars = z.number().int().positive().optional();
/** Send only this one of the message's tool calls. */
const OnlyToolCall = z.string().min(1).optional();

export const RpcMethods = {
  /* system */
  "system.health": method(
    Empty,
    z.object({
      ok: z.boolean(),
      podId: PodId,
      version: z.string(),
      protocolVersion: z.number().int(),
      uptimeSec: z.number().nonnegative(),
    }),
    "Daemon liveness and version info.",
  ),

  /* skills */
  "skills.list": method(
    z.object({ includeArchived: z.boolean().default(false) }).default({ includeArchived: false }),
    z.object({ skills: z.array(Skill) }),
    "List skills (on-demand runbooks the Helm agent loads with skill_read). Built-in worker skills (general, builder, browser) are always present.",
  ),
  "skills.get": method(
    z.union([z.object({ id: SkillId }), z.object({ slug: SkillSlug })]),
    z.object({ skill: Skill }),
    "Get one skill (with its full body) by id or slug.",
  ),
  "skills.upsert": method(SkillUpsertInput, z.object({ skill: Skill }), "Create or update a skill keyed by its (immutable) slug. Upserting an archived slug restores it."),
  "skills.archive": method(
    z.object({ id: SkillId, archived: z.boolean().default(true) }),
    z.object({ skill: Skill }),
    "Archive (or restore with archived=false) a skill. Archived skills leave the agent's skill index.",
  ),

  /* habits (plain-English standing preferences in every agent's context) */
  "habits.list": method(
    z.object({ includeArchived: z.boolean().default(false) }).default({ includeArchived: false }),
    z.object({ habits: z.array(UserHabit) }),
    "List the owner's habits: plain-English standing preferences added to every Helm agent's context.",
  ),
  "habits.upsert": method(HabitUpsertInput, z.object({ habit: UserHabit }), "Create a habit, or update one by id. `contextSummary` is the plain-English habit text."),
  "habits.setStance": method(
    z.object({ id: HabitId, stance: HabitStance }),
    z.object({ habit: UserHabit }),
    "Legacy: switch a structured habit's stance (allow / always ask). Kept for older clients.",
  ),
  "habits.delete": method(z.object({ id: HabitId }), z.object({ ok: z.literal(true) }), "Delete a habit."),

  /* projects */
  "projects.list": method(
    z.object({ includeArchived: z.boolean().default(false) }).default({ includeArchived: false }),
    z.object({ projects: z.array(Project) }),
    "List projects (active only unless includeArchived). Fresh pods have none; everything defaults to Global.",
  ),
  "projects.create": method(ProjectCreateInput, z.object({ project: Project }), "Create a project (slug auto-generated from the name)."),
  "projects.update": method(ProjectUpdateInput, z.object({ project: Project }), "Rename / recolor / re-describe a project."),
  "projects.archive": method(
    z.object({ id: ProjectId, archived: z.boolean().default(true) }),
    z.object({ project: Project }),
    "Archive (or restore with archived=false) a project. Its tasks, decisions and memory are kept.",
  ),
  "projects.thread": method(
    z.object({ projectId: ProjectId }),
    z.object({ thread: Thread }),
    "Ensure and return the project's canonical context chat (restoring it if archived).",
  ),

  /* tasks */
  "tasks.list": method(
    Page.extend({
      status: z.array(TaskStatus).optional(),
      domain: TaskDomain.optional(),
      /** Only tasks in this project; `null` = only Global tasks. Omit for all. */
      projectId: ProjectId.nullable().optional(),
      roleId: AgentId.optional(),
      query: z.string().optional(),
    }),
    pageOut(Task).extend({ counts: z.record(TaskStatus, z.number().int().nonnegative()).optional() }),
    "List tasks with optional filters and status counts across Work.",
  ),
  "tasks.get": method(
    z.union([z.object({ id: TaskId }), z.object({ key: TaskKey })]),
    z.object({ task: Task, breadcrumbs: z.array(Breadcrumb) }),
    "Fetch a task by id or human key (T-12) with its timeline.",
  ),
  "tasks.create": method(
    /** `id` is chosen by the client: repeating it returns the task already created. Older pods ignore it. */
    TaskCreateInput.extend({ id: TaskId.optional() }),
    z.object({ task: Task }),
    "Create a task.",
  ),
  "tasks.update": method(
    z.object({ id: TaskId, patch: TaskUpdateInput }),
    z.object({ task: Task }),
    "Patch a task. Status changes are validated against allowed transitions.",
  ),
  "tasks.comment": method(
    z.object({ id: TaskId, text: z.string().min(1) }),
    z.object({ breadcrumb: Breadcrumb }),
    "Append a comment breadcrumb to a task.",
  ),

  /* threads */
  "threads.list": method(
    Page.extend({
      taskId: TaskId.optional(),
      projectId: ProjectId.optional(),
      status: ThreadStatus.optional(),
      includeQuestions: z.boolean().optional(),
    }),
    pageOut(Thread),
    "List threads.",
  ),
  "threads.get": method(z.object({ threadId: ThreadId }), z.object({ thread: Thread }), "Fetch one thread, active or archived."),
  "threads.create": method(
    z.object({
      /** Chosen by the client: repeating it returns the chat already created. Older pods ignore it. A `task_thread` needs none: a task has only one. */
      id: ThreadId.optional(),
      /** Ignored beyond legacy compatibility: every chat belongs to Helm. */
      roleId: AgentId.optional(),
      title: z.string().default(""),
      kind: z.enum(["side_chat", "task_thread"]).default("side_chat"),
      taskId: TaskId.optional(),
      projectId: ProjectId.optional(),
      parentThreadId: ThreadId.optional(),
      branchFromMessageId: MessageId.optional(),
    }),
    z.object({ thread: Thread }),
    "Open a side chat or task thread, optionally branched from a message.",
  ),
  "threads.messages": method(
    Page.extend({
      threadId: ThreadId,
      toolPreviewChars: ToolPreviewChars,
      /**
       * Send this many characters of tool values, newest message first. Calls name the values left out in `omitted`,
       * and `threads.message` has them. Pods that predate it ignore it, so send `toolPreviewChars` too.
       */
      toolBudgetChars: z.number().int().nonnegative().optional(),
      /**
       * Like `toolBudgetChars` for a client that shows whole values and a line about each call: errors always come, and
       * an input left out is replaced by its `inputLine`. Pods that predate it ignore it and send every value.
       */
      toolRowBudgetChars: z.number().int().nonnegative().optional(),
    }),
    pageOut(ThreadMessage),
    "Page through a thread's messages, newest first.",
  ),
  "threads.message": method(
    z.union([
      z.object({ messageId: MessageId, threadId: ThreadId, taskId: TaskId.optional(), toolPreviewChars: ToolPreviewChars, toolCallId: OnlyToolCall }),
      z.object({ messageId: MessageId, threadId: ThreadId.optional(), taskId: TaskId, toolPreviewChars: ToolPreviewChars, toolCallId: OnlyToolCall }),
    ]),
    z.object({ message: ThreadMessage }),
    "Fetch one message by id within its thread or task.",
  ),
  "threads.send": method(
    z.object({
      threadId: ThreadId,
      /**
       * The new message's id, chosen by the client. Sending again with the same id (the reply was lost) returns the message
       * and run of the first attempt instead of posting twice. Older pods ignore it and choose their own.
       */
      messageId: MessageId.optional(),
      /** May be empty when the message carries attachments. */
      content: z.string(),
      attachments: z.array(Attachment).default([]),
      /** Wake the thread's agent after posting (default true). */
      wake: z.boolean().default(true),
      targetPodId: PodId.optional(),
      /**
       * When the thread's agent is mid-run: `steer` (default for the owner) delivers the message to the
       * active run right away (injected into the live turn, or the turn is interrupted and continued
       * with it); `followup` queues a run that starts after the active one finishes.
       */
      delivery: MessageDelivery.optional(),
    }).refine((p) => p.content.length > 0 || p.attachments.length > 0, { path: ["content"], message: "Write a message or attach a file" }),
    z.object({ message: ThreadMessage, runId: RunId.optional(), /** True when the message went to the already-active run (steered) instead of waking a new one. */
      steered: z.boolean().optional() }),
    "Post a message to a thread and optionally wake its agent. While a run is active the owner's message steers it by default (`delivery: \"followup\"` queues it after the run instead).",
  ),
  "threads.search": method(
    z.object({
      query: z.string().trim().min(1).max(200),
      limit: z.number().int().min(1).max(30).default(12),
    }),
    z.object({ items: z.array(ThreadSearchHit) }),
    "Search chats by title and message contents (every query word must match). One hit per thread, newest first, with the best matching message and a short redacted excerpt.",
  ),
  "threads.markRead": method(z.object({ threadId: ThreadId }), Ok, "Reset unread count."),
  "threads.archive": method(z.object({ threadId: ThreadId }), Ok, "Archive a thread (also clears its unread count)."),
  "threads.unarchive": method(
    z.object({ threadId: ThreadId }),
    z.object({ thread: Thread }),
    "Restore an archived thread to active, keeping its last-activity time.",
  ),
  "threads.linkTask": method(
    z.object({ threadId: ThreadId, taskId: TaskId.nullable() }),
    z.object({ thread: Thread, task: Task.optional() }),
    "Link, relink or unlink a side chat and a task (`taskId: null` unlinks). The chat keeps its history; the main chat and a task's dedicated thread cannot be relinked.",
  ),
  "threads.bulk": method(
    z.object({ threadIds: z.array(ThreadId).min(1).max(500), action: ThreadBulkAction }),
    z.object({ updated: z.number().int().min(0), threadIds: z.array(ThreadId) }),
    "Mark read, archive or unarchive many threads in one transaction. Unknown ids and no-op rows are skipped; role main threads are never archived. Returns the ids that changed.",
  ),
  "threads.links.list": method(
    ThreadLinkListInput.default({ includeRemoved: false, limit: 200 }),
    z.object({ items: z.array(ThreadLink) }),
    "List external links attached to a thread, a task's threads, or matching a kind / externalId.",
  ),
  "threads.links.attach": method(
    ThreadLinkAttachInput,
    z.object({ link: ThreadLink, created: z.boolean() }),
    "Attach (or idempotently update / restore) an external link on a chat thread.",
  ),
  "threads.links.update": method(
    ThreadLinkUpdateInput,
    z.object({ link: ThreadLink }),
    "Update a thread link's title, url, status, metadata, or watch state.",
  ),
  "threads.links.remove": method(
    z.object({ id: ThreadLinkId }),
    z.object({ ok: z.literal(true), link: ThreadLink }),
    "Soft-remove a thread link (replicated LWW tombstone).",
  ),

  /* agents & runs */
  "agents.list": method(
    Empty,
    z.object({ roles: z.array(AgentRole), defaultRoleId: AgentId.optional() }),
    "Helm's agent configuration: the one canonical Helm agent (when seeded) and its id.",
  ),
  "agents.upsert": method(
    AgentRoleUpsertInput,
    z.object({ role: AgentRole }),
    "Update Helm's agent configuration (model, harness, instructions, pod overrides).",
  ),
  "runs.list": method(
    Page.extend({
      threadId: ThreadId.optional(),
      taskId: TaskId.optional(),
      status: z.array(AgentRunStatus).optional(),
    }),
    pageOut(AgentRun),
    "List agent runs.",
  ),
  "runs.cancel": method(z.object({ runId: RunId }), z.object({ run: AgentRun }), "Cancel a run."),

  /* decisions replicated from pods before v0.1.75 */
  "decisions.list": method(
    Page.extend({
      status: z.array(DecisionStatus).optional(),
      taskId: TaskId.optional(),
      /** Decisions in this project (directly or via their task); `null` = only Global. Omit for all. */
      projectId: ProjectId.nullable().optional(),
    }),
    pageOut(DecisionRequest),
    "List decision requests (the approval inbox).",
  ),
  "decisions.resolve": method(
    z.object({ id: DecisionId, resolution: DecisionResolution }),
    z.object({ decision: DecisionRequest, allowance: Allowance.optional() }),
    "Approve once, approve and grant a standing allowance, or deny.",
  ),
  "quietTime.get": method(Empty, z.object({ config: QuietTimeConfig }), "Read quiet-time settings."),
  "quietTime.set": method(z.object({ config: QuietTimeConfig }), z.object({ config: QuietTimeConfig }), "Update."),

  /* memory */
  "memory.search": method(
    MemorySearchInput,
    z.object({
      hits: z.array(MemorySearchHit),
      /** Episodic memories matching the query (FTS5 over content, plus title / path metadata); previews only. */
      episodes: z.array(MemoryEpisode).optional(),
    }),
    "Hybrid (FTS + vector + graph) search over current facts, plus full-text matches among episodic memories. With projectId: that project + Global; without: every project + Global.",
  ),
  "memory.episodes.list": method(
    z.object({
      limit: z.number().int().min(1).max(200).default(50),
      /** Exact episode kind (`note`, `message`, `run`, ...). */
      kind: z.string().trim().min(1).optional(),
      /** Full-text filter (FTS5 over content, LIKE over metadata); results then rank by relevance. */
      query: z.string().trim().min(1).optional(),
      /** Content preview size per episode (full text via `memory.episodes.get`). */
      maxContentChars: z.number().int().min(0).max(1_000_000).default(4000),
    }).default({ limit: 50, maxContentChars: 4000 }),
    z.object({ episodes: z.array(MemoryEpisode), total: z.number().int().nonnegative() }),
    "Browse episodic memories (newest first) with optional kind / full-text filters.",
  ),
  "memory.episodes.get": method(
    z.object({ id: z.string().min(1) }),
    z.object({ episode: MemoryEpisode }),
    "Fetch one episodic memory with its full content.",
  ),
  "memory.facts.list": method(
    z.object({
      entity: z.string().trim().min(1).optional(),
      /** Only facts true now (not superseded / expired). */
      onlyCurrent: z.boolean().default(true),
      limit: z.number().int().min(1).max(500).default(100),
    }).default({ onlyCurrent: true, limit: 100 }),
    z.object({
      facts: z.array(MemoryFact),
      /** Distinct entities with fact counts (most facts first, top 200). */
      entities: z.array(MemoryEntityCount),
      total: z.number().int().nonnegative(),
    }),
    "Browse knowledge-graph facts (most recently learned first) and the known entities.",
  ),
  "memory.facts.history": method(
    z.object({ entity: z.string().min(1), predicate: z.string().optional() }),
    z.object({ facts: z.array(MemoryFact) }),
    "Full bi-temporal history for an entity.",
  ),
  "memory.blocks.list": method(
    MemoryProjectScope.extend({ scope: MemoryScope.optional(), scopeId: z.string().optional() }),
    z.object({ blocks: z.array(WorkingMemoryBlock) }),
    "List working-memory blocks. With projectId: that project's blocks (+ Global and role/task blocks unless includeGlobal=false).",
  ),
  "memory.blocks.create": method(
    z.object({
      label: z.string().trim().min(1).max(120),
      content: z.string().default(""),
      /** Omit for a Global block. */
      projectId: ProjectId.optional(),
    }),
    z.object({ block: WorkingMemoryBlock, created: z.boolean() }),
    "Create a working-memory block scoped to Global or a project (returns the existing one if the label is taken).",
  ),
  "memory.blocks.update": method(
    z.object({ id: BlockId, content: z.string(), expectedVersion: z.number().int().nonnegative() }),
    z.object({ block: WorkingMemoryBlock }),
    "Update a block with optimistic concurrency (fails on version mismatch).",
  ),
  "memory.matters.list": method(
    Page.extend({
      includeArchived: z.boolean().default(false),
      entityType: MatterEntityType.optional(),
      entityId: z.string().trim().min(1).optional(),
    }),
    pageOut(Matter),
    "List Matters (unified memory), most recently active first, with their active associations.",
  ),
  "memory.matters.get": method(
    z.object({ id: MatterId }),
    z.object({ matter: MatterDetail }),
    "One Matter with its full immutable evidence timeline and active links.",
  ),
  "memory.matters.search": method(
    MatterSearchInput,
    z.object({ matters: z.array(MatterDetail) }),
    "Hybrid (full-text + vector) search over Matters (title, summary, evidence), optionally filtered by an associated entity or project.",
  ),
  "memory.matters.create": method(
    z.object({
      title: z.string().trim().min(1).max(200),
      summary: z.string().trim().max(500).default(""),
      /** First evidence entry (defaults to the summary). */
      body: z.string().trim().max(20_000).optional(),
      associations: z.array(MatterAssociationInput).max(20).default([]),
    }),
    z.object({ matter: MatterDetail }),
    "Create a Matter by hand (evidence source `user_ui`).",
  ),
  "memory.matters.update": method(
    z.object({
      id: MatterId,
      expectedLockVersion: z.number().int().nonnegative(),
      title: z.string().trim().min(1).max(200).optional(),
      summary: z.string().trim().max(500).optional(),
      /** Append a note to the evidence timeline. */
      note: z.string().trim().min(1).max(20_000).optional(),
      /** Associate this Matter with additional entities (e.g. a project). */
      addAssociations: z.array(MatterAssociationInput).max(20).optional(),
      /** End existing associations by edge id. */
      removeAssociationIds: z.array(MatterEdgeId).max(20).optional(),
    }),
    z.object({ matter: MatterDetail }),
    "Edit a Matter's title / summary, append a note, or update entity associations (fails with conflict on a stale lockVersion).",
  ),
  "memory.matters.archive": method(
    z.object({ id: MatterId, archived: z.boolean().default(true), expectedLockVersion: z.number().int().nonnegative().optional() }),
    z.object({ matter: MatterDetail }),
    "Archive (or restore with archived=false) a Matter. Archived Matters leave agent context and default search.",
  ),

  /* events & connectors */
  "events.list": method(
    Page.extend({ source: EventSource.optional() }),
    pageOut(InboundEvent),
    "List inbound events.",
  ),
  "routing.rules.list": method(Empty, z.object({ rules: z.array(EventRoutingRule) }), "List routing rules."),
  "routing.rules.upsert": method(
    z.object({ rule: EventRoutingRule.partial({ id: true }) }),
    z.object({ rule: EventRoutingRule }),
    "Create or update a routing rule.",
  ),
  "routing.rules.delete": method(z.object({ id: RuleId }), Ok, "Delete a routing rule."),
  "connectors.list": method(Empty, z.object({ connectors: z.array(ConnectorConfig) }), "List connectors."),
  "connectors.upsert": method(
    z.object({ connector: ConnectorConfig.partial({ id: true, status: true }) }),
    z.object({ connector: ConnectorConfig }),
    "Create or update a connector.",
  ),
  "connectors.delete": method(z.object({ id: ConnectorId }), Ok, "Delete a connector."),

  /* mesh */
  "mesh.pods.list": method(
    Empty,
    z.object({
      pods: z.array(PodNode),
      /** Display names for all known pods (live mesh peers + replicated `mesh.pod.*` identities). */
      podNames: z.record(z.string(), z.string()).optional(),
    }),
    "List known pods.",
  ),
} as const;

export type RpcMethodMap = typeof RpcMethods;
export type RpcMethod = keyof RpcMethodMap;
export const RpcMethodName = z.enum(Object.keys(RpcMethods) as [RpcMethod, ...RpcMethod[]]);

/** What callers pass (defaults optional). */
export type RpcInput<M extends RpcMethod> = z.input<RpcMethodMap[M]["input"]>;
/** What handlers receive after parsing (defaults applied). */
export type RpcParams<M extends RpcMethod> = z.output<RpcMethodMap[M]["input"]>;
export type RpcOutput<M extends RpcMethod> = z.output<RpcMethodMap[M]["output"]>;

/** Server-side handler map shape — implement once in core, expose over HTTP/WS and as agent tools. */
export type RpcHandlers<Ctx = unknown> = {
  [M in RpcMethod]: (params: RpcParams<M>, ctx: Ctx) => Promise<RpcOutput<M>>;
};

export const RpcRequest = z.object({
  id: z.string().min(1),
  method: RpcMethodName,
  params: z.unknown().optional(),
});
export type RpcRequest = z.infer<typeof RpcRequest>;

export const RpcErrorCode = z.enum([
  "bad_request",
  "unauthorized",
  "forbidden",
  "not_found",
  "conflict",
  "precondition_failed",
  "needs_approval",
  "rate_limited",
  "internal",
  "unavailable",
]);
export type RpcErrorCode = z.infer<typeof RpcErrorCode>;

export const RpcError = z.object({
  code: RpcErrorCode,
  message: z.string(),
  data: z.unknown().optional(),
});
export type RpcError = z.infer<typeof RpcError>;

export const RpcResponse = z.discriminatedUnion("ok", [
  z.object({ id: z.string(), ok: z.literal(true), result: z.unknown() }),
  z.object({ id: z.string(), ok: z.literal(false), error: RpcError }),
]);
export type RpcResponse = z.infer<typeof RpcResponse>;

/** Validate params for a known method. Throws ZodError on invalid input. */
export function parseRpcParams<M extends RpcMethod>(m: M, params: unknown): RpcParams<M> {
  return RpcMethods[m].input.parse(params ?? {}) as RpcParams<M>;
}

/* ------------------------------------------------------------------------ */
/* Live stream (WebSocket frames / SSE `data:` payloads)                    */
/* ------------------------------------------------------------------------ */

/** A watched / observed T3 Code thread changed status, title, link, or run. Topic `t3`. */
export const T3WatchUpdatedEvent = z.object({ type: z.literal("t3.watch.updated"), watch: T3CodeWatch });
export type T3WatchUpdatedEvent = z.infer<typeof T3WatchUpdatedEvent>;

/** A reply that is still streaming: what its `message.delta` and `message.tool_call` events have added up to. */
export const LiveMessage = z.object({
  threadId: ThreadId,
  runId: RunId,
  messageId: MessageId,
  text: z.string(),
  /** In the order they started. `at`: how much of `text` came before the call. Large values may be `omitted`. */
  tools: z.array(z.object({ at: z.number().int().nonnegative(), call: ToolCall })),
});
export type LiveMessage = z.infer<typeof LiveMessage>;

export const HelmStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("task.created"), task: Task }),
  z.object({ type: z.literal("task.updated"), task: Task, changed: z.array(z.string()) }),
  z.object({ type: z.literal("breadcrumb.added"), breadcrumb: Breadcrumb }),
  z.object({ type: z.literal("thread.created"), thread: Thread }),
  z.object({ type: z.literal("thread.updated"), thread: Thread }),
  z.object({ type: z.literal("message.created"), message: ThreadMessage }),
  /** Incremental assistant text while a run streams; finalized by `message.created`. */
  z.object({
    type: z.literal("message.delta"),
    threadId: ThreadId,
    runId: RunId,
    messageId: MessageId,
    delta: z.string(),
  }),
  /**
   * Live tool call state while a run streams (created, input updated, blocked on a decision,
   * finished). Upserted by `toolCall.id` under the same `messageId` as `message.delta`;
   * finalized by `message.created` (or the run reaching a terminal status).
   */
  z.object({
    type: z.literal("message.tool_call"),
    threadId: ThreadId,
    runId: RunId,
    messageId: MessageId,
    toolCall: ToolCall,
  }),
  /**
   * Every reply this pod is streaming right now, sent to one subscriber when it subscribes: after the replayed events and
   * before any newer one, so later deltas continue exactly where `text` ends. It replaces all live text the client holds;
   * a reply that is not listed is over. Its `seq` is the latest one, which the client may already have seen.
   */
  z.object({ type: z.literal("message.live"), messages: z.array(LiveMessage) }),
  z.object({ type: z.literal("agent.deleted"), agentId: AgentId }),
  z.object({ type: z.literal("agent.default_changed"), defaultRoleId: AgentId.nullable() }),
  z.object({ type: z.literal("project.created"), project: Project }),
  z.object({ type: z.literal("project.updated"), project: Project }),
  z.object({ type: z.literal("project.archived"), project: Project }),
  z.object({ type: z.literal("skill.updated"), skill: Skill }),
  z.object({ type: z.literal("habit.updated"), habit: UserHabit }),
  z.object({ type: z.literal("habit.deleted"), habitId: HabitId }),
  z.object({ type: z.literal("run.started"), run: AgentRun }),
  z.object({ type: z.literal("run.updated"), run: AgentRun }),
  z.object({ type: z.literal("run.finished"), run: AgentRun }),
  z.object({ type: z.literal("decision.requested"), decision: DecisionRequest }),
  z.object({ type: z.literal("decision.resolved"), decision: DecisionRequest }),
  z.object({ type: z.literal("allowance.changed"), allowance: Allowance }),
  z.object({ type: z.literal("memory.fact.added"), fact: MemoryFact }),
  z.object({ type: z.literal("memory.block.updated"), block: WorkingMemoryBlock }),
  z.object({ type: z.literal("memory.matter.updated"), matter: Matter }),
  z.object({ type: z.literal("event.received"), event: InboundEvent }),
  z.object({ type: z.literal("connector.status"), connectorId: ConnectorId, status: ConnectorStatus }),
  z.object({ type: z.literal("pod.status"), podId: PodId, status: PodStatus }),
  /** Chunked op-log sync progress with one peer (throttled; always sent on phase changes). */
  z.object({ type: z.literal("mesh.sync.progress"), progress: PeerSyncProgress }),
  z.object({ type: z.literal("quiet_time.changed"), config: QuietTimeConfig }),
  UpdateStatusEvent,
  SecretRequestCreatedEvent,
  SecretRequestResolvedEvent,
  UpdateClientCommandEvent,
  T3WatchUpdatedEvent,
  ThreadLinkUpdatedEvent,
  ThreadLinkRemovedEvent,
  /** Ask a browser plugin to put a chat on screen (Ask Helm). Sent only to clients that subscribed to `desktop`. */
  z.object({ type: z.literal("desktop.show_chat"), requestId: z.string(), threadId: ThreadId }),
  z.object({ type: z.literal("desktop.show_page"), requestId: z.string(), path: z.string() }),
  z.object({ type: z.literal("heartbeat") }),
]);
export type HelmStreamEvent = z.infer<typeof HelmStreamEvent>;

/** Topic = prefix before the first dot (`task`, `run`, `decision`, ...). */
export const streamTopicOf = (e: Pick<HelmStreamEvent, "type">): string => e.type.split(".")[0] ?? e.type;

export const HelmClientFrame = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("rpc"), request: RpcRequest }),
  z.object({
    kind: z.literal("subscribe"),
    /** Empty or omitted = all topics. */
    topics: z.array(z.string()).default([]),
    /** Resume after this sequence number (replays missed events if retained). */
    sinceSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({ kind: z.literal("unsubscribe"), topics: z.array(z.string()).default([]) }),
]);
export type HelmClientFrame = z.infer<typeof HelmClientFrame>;

export const HelmServerFrame = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("hello"),
    podId: PodId,
    serverVersion: z.string(),
    streamId: z.string().optional(),
    /** Latest sequence number. A new client subscribes with it as `sinceSeq` to miss nothing in between. */
    seq: z.number().int().nonnegative().optional(),
    protocolVersion: z.number().int(),
  }),
  z.object({ kind: z.literal("rpc_result"), response: RpcResponse }),
  z.object({ kind: z.literal("event"), seq: z.number().int().nonnegative(), at: Timestamp, event: HelmStreamEvent }),
]);
export type HelmServerFrame = z.infer<typeof HelmServerFrame>;
