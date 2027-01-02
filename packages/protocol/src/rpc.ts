import { z } from "zod";
import { ComputerFacts } from "./computers";
import { cleanDeviceName, ClientProofSchema } from "./device-name";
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
  HubAgentModeSchema,
  HubAuditEntrySchema,
  HubCloudFolderStatusSchema,
  HubCloudPodSchema,
  HubCloudRegionInfoSchema,
  HubConfigPatchSchema,
  HubDeviceSchema,
  HubFleetSyncStatusSchema,
  HubIdentitySchema,
  HubStatusSchema,
  HubWebhookCreateInputSchema,
  HubWebhookNewSecretInputSchema,
  HubWebhookSchema,
  HubWebhookUpdateInputSchema,
  HubWebhookWithSecretSchema,
  IssueKindSchema,
  IssueReportInputSchema,
  IssueReportSchema,
  IssueStatusSchema,
  AutomationRunStatusSchema,
} from "./hub";
import { HubInviteForPodSchema, HubInviteLinkSchema } from "./hub-join";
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
import { AppDocSchema, AppIdSchema, AppVersionIdSchema, ComponentIdSchema, HubAppIdSchema, PageIdSchema, StudioConnectionIdSchema } from "./apps";
import {
  AppsActionInputSchema,
  AppsActionResultSchema,
  AppsAutoPageInputSchema,
  AppsAutoPageResultSchema,
  AppsCheckInputSchema,
  AppsCheckResultSchema,
  AppsConnectionsResultSchema,
  AppsCreateInputSchema,
  AppsEditInputSchema,
  AppsEditResultSchema,
  AppRemovedNoticeSchema,
  AppsPageInputSchema,
  AppsPageResultSchema,
  AppsSaveDocInputSchema,
  AppsSaveDocResultSchema,
  AppSummarySchema,
  AppVersionSummarySchema,
  CompanySetupStatusSchema,
  ConflictResolutionAnswerSchema,
  HubApprovalItemSchema,
  HubCatalogueAppSchema,
  HubUserRoleSchema,
} from "./apps-rpc";
import { ChatUi } from "./chat-ui";
import { ConflictSchema, SetupItemKindSchema } from "./merge";
import { ActivityListInput, ActivityListResult, ActivityRecordInput } from "./activity";
import { DiagnosticsResult } from "./diagnostics";
import { PodDiagnosticsBundle } from "./diag-log";
import { SecretRequest, SecretRequestStatus } from "./secret-requests";
import { MeshUpdateStatus, UpdateApplyInput, UpdateApplyResult, UpdateConfig } from "./updates";
import { SecretRequestCreatedEvent, SecretRequestResolvedEvent, UpdateClientCommandEvent, UpdateStatusEvent } from "./stream";
import { Attachment, RunWork, Timestamp, ToolCall } from "./common";
import {
  AgentId,
  ChatUiId,
  ConnectorId,
  HubWebhookId,
  MatterEdgeId,
  MatterId,
  MessageId,
  PodId,
  ProjectId,
  RunId,
  TaskId,
  TaskKey,
  ThreadId,
  ThreadLinkId,
  TriggerId,
} from "./ids";
import {
  ModelConfig,
  AgentRole,
  AgentRoleUpsertInput,
  AgentRun,
  AgentRunStatus,
  MessageOrder,
  RunOn,
  Thread,
  ThreadBulkAction,
  ThreadKind,
  ThreadMessage,
  MessageDelivery,
  ThreadStatus,
} from "./agents";
import { AcpAgentInfo, AcpPreset } from "./acp";
import { AcpModelsResult } from "./models";
import { ConnectorConfig, ConnectorStatus } from "./events";
import {
  Matter,
  MatterDetail,
  MatterEntityType,
  MatterAssociationInput,
  MatterSearchInput,
} from "./memory";
import { Project, ProjectCreateInput, ProjectUpdateInput } from "./projects";
import { Skill, SkillId, SkillSlug, SkillUpsertInput } from "./skills";
import { BrowserCapability, BrowserTabInfo, PairedDevice, PairTicketKind, PairTicketStatus, PeerSyncProgress, PodNode, PodStatus, SyncCursor } from "./mesh";
import { QuietTimeConfig } from "./quiet-time";
import { RunComputer, RunPlacement } from "./run-continuity";
import { TriggerDraft, TriggerInput, TriggerView } from "./triggers";
import { HabitId, HabitUpsertInput, UserHabit } from "./habits";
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
import { PodBrowserTab, WebApp, WebAppUpsertInput } from "./browser-workspace";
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

/** One `threads.find` match inside a single chat (including messages not yet loaded by the client). */
export const ThreadFindHit = z.object({
  messageId: MessageId,
  createdAt: Timestamp,
  snippet: z.string(),
});
export type ThreadFindHit = z.infer<typeof ThreadFindHit>;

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

/** Who wrote it. A phone is no computer, so "here" in the owner's order does not mean the one it talks to. */
const From = z.literal("phone").optional();
/** The time zone of the app, for "tomorrow at 9". The last one that wrote counts (`HelmCore.ownerTimezone`). */
const OwnerTimezone = z.string().max(100).optional();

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
  "secrets.requests.list": method(z.object({ status: z.array(SecretRequestStatus).optional(), threadId: ThreadId.optional() }).default({}), z.object({ items: z.array(SecretRequest) }), "List secret input cards: of this pod, and of the pods within reach."),
  "secrets.requests.submit": method(z.object({ id: z.string().min(1), values: z.record(z.string(), z.string()) }), z.object({ request: SecretRequest }), "Submit values privately to a secret input card."),
  "secrets.requests.cancel": method(z.object({ id: z.string().min(1), reason: z.string().optional() }), z.object({ request: SecretRequest }), "Cancel a secret input card."),
  "board.dispatch": method(
    z.object({
      taskId: TaskId,
      body: z.string().optional(),
      /** Chosen by the client: repeating it answers with the first dispatch instead of starting another. Older pods ignore it. */
      requestId: z.string().min(1).max(64).optional(),
      from: From,
      /** Where the task's chat runs from now on. `null`: the owner's order. */
      runOn: RunOn.nullable().optional(),
    }),
    z.object({
      task: Task,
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
    ardia: z.object({
      connected: z.boolean(),
      sessions: z.array(z.object({
        id: z.string(),
        tabs: z.number().int(),
      })),
      delegatedTabs: z.number().int(),
    }),
    tabs: z.array(BrowserTabInfo.extend({ sessionId: z.string(), paused: z.boolean() })),
    managed: z.object({ available: z.boolean(), running: z.boolean() }),
    peers: z.array(z.object({ podId: z.string(), baseUrl: z.string(), browsers: z.array(BrowserCapability) })),
  }), "Browser capabilities, whether Ardia is connected, and the tabs agents may use there."),
  "browser.stop_all": method(z.object({ reason: z.string().optional() }).default({}), Ok, "Emergency stop: ends running browser steps, revokes all delegations and closes the pod browser's tabs."),
  "browser.pairing": method(Empty, z.object({ token: z.string() }), "The token Helm's plugin in Ardia signs in to `/ws/chrome-ext` with (owner only)."),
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
  "secrets.list": method(Empty, z.object({ names: z.array(z.string()), localOnly: z.array(z.string()).optional() }), "Names of stored secrets (never values)."),
  "secrets.set": method(z.object({ name: z.string().regex(/^[\w./-]+$/), value: z.string().min(1), localOnly: z.boolean().optional() }), z.object({ ref: z.string() }),
    "Store a secret (referenced as secret:<name>); set localOnly to keep it only on this computer."),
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
  "agents.stand_in": method(z.object({ id: z.string().min(1) }), z.object({ model: ModelConfig.nullable() }),
    "The model that would answer on this pod now in place of the agent's saved one, when that is Helm's own first pick and nobody here can use it."),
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
      from: From,
      timezone: OwnerTimezone,
    }),
    z.object({ runId: RunId, threadId: z.string(), messageId: z.string().optional() }),
    "Start a Helm run: post `content` and / or `attachments` to a thread (or Helm's main chat / a new task side chat) and wake it. With neither it re-wakes the thread, unless a run is already queued or running there. `agent` is legacy and ignored.",
  ),
  "triggers.list": method(Empty, z.object({ items: z.array(TriggerView) }), "Schedules, reminders and events that start Helm, by next time, then by name."),
  "triggers.draft": method(
    z.object({ prompt: z.string().trim().min(1).max(2000), timezone: z.string().optional() }),
    z.object({ draft: TriggerDraft }),
    "Turn a plain-English description into a proposed schedule using Helm's agent, without saving it yet.",
  ),
  "triggers.save": method(TriggerInput, z.object({ item: TriggerView }), "Create a trigger, or change the named fields of one."),
  "triggers.delete": method(z.object({ id: TriggerId }), Ok, "Delete a trigger. Its chat stays."),
  "triggers.runNow": method(z.object({ id: TriggerId }), z.object({ threadId: ThreadId, runId: RunId }),
    "Do what the trigger says now, also when it is switched off or the Hub does not answer."),
  "runs.get": method(z.object({ runId: RunId }), z.object({ run: AgentRun }), "Fetch one run."),
  "runs.continue_here": method(z.object({ runId: RunId }), z.object({}),
    "Go on with a run this pod holds still (see the `run.checking` event) without waiting for the Hub's answer."),
  "power.sleeping": method(Empty, z.object({}), "The Helm app: this computer is about to sleep."),
  "power.woke": method(Empty, z.object({}), "The Helm app: this computer woke up."),
  "cli.list": method(Empty, z.object({
    clis: z.array(z.object({ name: z.string(), path: z.string(), description: z.string(), custom: z.boolean() })),
  }), "Discovered and registered CLIs."),
  "acp.discover": method(z.object({ refresh: z.boolean().default(false) }).default({ refresh: false }),
    z.object({ agents: z.array(AcpAgentInfo) }), "ACP agent harnesses detected on this pod (PATH, known locations, npx)."),
  "ai.readiness": method(
    z.object({ refresh: z.boolean().default(false) }).default({ refresh: false }),
    z.object({
      ready: z.boolean(),
      currentModelReady: z.boolean(),
      harnesses: z.array(z.object({
        preset: z.enum(["claude-acp", "codex-acp", "antigravity-acp", "gemini-acp", "opencode"]),
        label: z.string(),
        installed: z.boolean(),
        signedIn: z.boolean(),
        viaHub: z.boolean(),
        refused: z.boolean(),
        signInCommand: z.string().optional(),
        installUrl: z.string().optional(),
      })),
      apiProviders: z.array(z.object({
        provider: z.enum(["anthropic", "openai", "gemini", "openrouter"]),
        label: z.string(),
        configured: z.boolean(),
        viaHub: z.boolean(),
        secretName: z.string(),
        defaultModel: z.string(),
      })),
      company: z.object({
        connected: z.boolean(),
        mode: HubAgentModeSchema,
        providesAi: z.boolean(),
        message: z.string().optional(),
      }),
    }),
    "What AI apps, company AI accounts, and API keys are ready on this computer right now.",
  ),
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
    peers: z.array(MeshPeerState),
    pods: z.array(PodNode),
    /** Known facts per computer (`podId` → facts), including Hub-only computers without a local `pods` row. */
    computerFacts: z.record(z.string(), ComputerFacts).optional(),
  }), "Mesh mode and peers."),
  "mesh.sync": method(Empty, z.object({
    results: z.record(z.string(), z.union([MeshSyncStats, z.object({ error: z.string() })])),
  }), "Sync with all peers now."),
  "mesh.ticket.create": method(
    z.object({ kind: PairTicketKind.default("computer") }).default({ kind: "computer" }),
    z.object({
      ticketId: z.string(),
      kind: PairTicketKind,
      podId: PodId,
      podName: z.string(),
      advertiseUrl: z.string(),
      /** False when the advertised URL is loopback-only, so other machines cannot reach it. */
      reachable: z.boolean(),
      warning: z.string().optional(),
      /** One-time pairing code (`helm-pair:...`) containing only URL + short-lived ticket. */
      code: z.string(),
      /** One-time pairing link (`helm://pair?code=...`) for scanning on a phone. */
      uri: z.string(),
      expiresAt: Timestamp,
    }),
    "Create a one-time pairing ticket (valid 10 minutes, single use) for connecting a phone or another computer.",
  ),
  "mesh.ticket.status": method(
    z.object({ ticketId: z.string().min(1) }),
    z.object({
      ticketId: z.string(),
      kind: PairTicketKind,
      status: PairTicketStatus,
      expiresAt: Timestamp,
      deviceId: z.string().optional(),
      deviceName: z.string().optional(),
      usedAt: Timestamp.optional(),
    }),
    "Check whether a one-time pairing ticket is still pending, used (with the connected device's name), cancelled, or expired.",
  ),
  "mesh.ticket.cancel": method(
    z.object({ ticketId: z.string().min(1) }),
    z.object({ ok: z.literal(true), cancelled: z.boolean() }),
    "Cancel an unused pairing ticket (called automatically when the pairing dialog closes).",
  ),
  "mesh.devices.list": method(
    Empty,
    z.object({ devices: z.array(PairedDevice) }),
    "List paired phones and devices with their own revocable access tokens.",
  ),
  "mesh.devices.remove": method(
    z.object({ id: z.string().min(1) }),
    z.object({
      ok: z.literal(true),
      removed: z.boolean(),
      /** True when the device is paired on another computer that is currently offline (will be revoked when it comes back). */
      pending: z.boolean().optional(),
      pendingPodId: PodId.optional(),
      /** All device ids revoked together (e.g. every legacy full-access pairing on a computer whose main key rotated). */
      revokedIds: z.array(z.string()).optional(),
      devices: z.array(PairedDevice),
    }),
    "Revoke a paired device's access token immediately and disconnect it.",
  ),
  "mesh.devices.rename": method(
    z.object({
      id: z.string().min(1),
      name: z.string().transform((v) => cleanDeviceName(v)).pipe(z.string().min(1).max(80)),
      clientId: z.string().trim().min(1).max(120).optional(),
      clientProof: ClientProofSchema.optional(),
      auto: z.boolean().optional(),
    }),
    z.object({ ok: z.literal(true), updated: z.boolean(), devices: z.array(PairedDevice) }),
    "Rename a paired device (a phone may rename only itself).",
  ),
  "mesh.add_peer": method(
    z.object({ pairCode: optionalText, url: optionalText, ticket: optionalText, meshToken: optionalText })
      .refine((p) => !!(p.pairCode || p.url), { message: "Provide a pairing code or a computer address." }),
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
    z.object({ config: HubConfigPatchSchema, apiKey: z.string().trim().min(1).optional() }),
    HubStatusSchema,
    "Update Helm Hub settings (URL, proxying, polling limits). `apiKey`: a new key for this pod, which goes to its secret store together with the settings.",
  ),
  "hub.account": method(
    Empty,
    z.object({ devices: z.array(HubDeviceSchema), log: z.array(HubAuditEntrySchema) }),
    "The signed-in person's devices on Helm Hub, and what was done to their account.",
  ),
  "hub.devices.list": method(
    Empty,
    z.object({
      connected: z.boolean(),
      hubHost: z.string().optional(),
      devices: z.array(HubDeviceSchema),
      error: z.string().optional(),
    }),
    "List the signed-in person's devices on Helm Hub.",
  ),
  "hub.devices.signOut": method(
    z.object({ id: z.string().min(1) }),
    z.object({ ok: z.literal(true) }),
    "Sign one of the person's own devices out of Helm Hub, for good.",
  ),
  "hub.devices.rename": method(
    z.object({ id: z.string().min(1), label: z.string().transform((v) => cleanDeviceName(v)).pipe(z.string().min(1).max(80)) }),
    z.object({ device: HubDeviceSchema }),
    "Rename one of the person's own devices on Helm Hub.",
  ),
  "hub.devices.invite": method(Empty, HubInviteLinkSchema, "Make a one-time link that signs in another phone or computer of this person."),
  "hub.test": method(
    z.object({ config: HubConfigPatchSchema.optional(), apiKey: z.string().trim().min(1).optional() }).default({}),
    z.object({
      ok: z.boolean(),
      identity: HubIdentitySchema.nullable(),
      latencyMs: z.number().int().nonnegative().optional(),
      error: z.string().optional(),
    }),
    "Verify the Helm Hub connection (optionally with unsaved settings and an unsaved key). Saves nothing.",
  ),
  "hub.syncNow": method(
    Empty,
    z.object({ status: HubStatusSchema, eventsProcessed: z.number().int().nonnegative() }),
    "Immediately sync identity and automations with Helm Hub and poll queued events.",
  ),
  "hub.invite": method(
    z.object({ link: z.string().trim().min(1).max(2_048) }),
    HubInviteForPodSchema,
    "Read who a Helm Hub join link is for. Does not use the link up.",
  ),
  "hub.join": method(
    z.object({ link: z.string().trim().min(1).max(2_048), agreed: z.array(z.string()).default([]) }),
    HubStatusSchema,
    "Join a Helm Hub with a join link (`agreed`: the commands from `hub.invite` that the person saw): trade it for this pod's own key, which stays in its secret store, connect, and sync the company setup.",
  ),
  "hub.webhooks.list": method(
    Empty,
    z.object({ webhooks: z.array(HubWebhookSchema) }),
    "The signed-in user's own webhooks on Helm Hub.",
  ),
  "hub.webhooks.create": method(
    HubWebhookCreateInputSchema,
    HubWebhookWithSecretSchema,
    "Create a webhook on Helm Hub. The Hub makes its address, and its secret except for Slack.",
  ),
  "hub.webhooks.update": method(
    HubWebhookUpdateInputSchema,
    z.object({ webhook: HubWebhookSchema }),
    "Rename, pause or resume a webhook.",
  ),
  "hub.webhooks.newSecret": method(
    HubWebhookNewSecretInputSchema,
    HubWebhookWithSecretSchema,
    "Give a webhook a new secret at the same address. The old one stops at once.",
  ),
  "hub.webhooks.delete": method(
    z.object({ id: HubWebhookId }),
    z.object({ deleted: z.boolean() }),
    "Delete a webhook. Its address never comes back.",
  ),
  "hub.cloud.status": method(
    Empty,
    z.object({
      pod: HubCloudPodSchema.nullable(),
      regions: z.array(HubCloudRegionInfoSchema),
      preferredRegion: z.string().nullable(),
      error: z.string().optional(),
    }),
    "Read this user's Cloud Pod status and available regions from Helm Hub.",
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
    "Ensure this user has a running Cloud Pod in the nearest region (auto-provisions on first call).",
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
    z.object({
      /** Delete the files that are gone from this folder everywhere, if there are no more than this. */
      confirmDeletes: z.number().int().positive().optional(),
      /** Set the folder up again and bring back everything the Hub has; nothing is deleted. */
      restoreMissing: z.boolean().optional(),
    }).default({}),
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
      includeHub: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).default(100),
    }).default({ limit: 100 }),
    z.object({ items: z.array(IssueReportSchema) }),
    "List issue reports filed from this pod (and optionally open reports from Helm Hub), newest first.",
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
    "Share a personal automation with the company through Company Setup on Helm Hub.",
  ),

  /* unified apps (store, runtime, sharing) & company setup */
  "apps.list": method(
    z.object({ includeDeleted: z.boolean().optional() }).default({}),
    z.object({
      items: z.array(AppSummarySchema),
      notices: z.array(AppRemovedNoticeSchema).optional(),
    }),
    "List this person's apps (personal and from the company).",
  ),
  "apps.get": method(
    z.object({ appId: AppIdSchema }),
    z.object({ summary: AppSummarySchema, doc: AppDocSchema, version: AppVersionSummarySchema.nullable() }),
    "Read one app's current document, summary, and head version.",
  ),
  "apps.create": method(
    AppsCreateInputSchema,
    z.object({ summary: AppSummarySchema, doc: AppDocSchema, version: AppVersionSummarySchema }),
    "Create a new app (blank or from a supplied AppDoc).",
  ),
  "apps.edit": method(
    AppsEditInputSchema,
    AppsEditResultSchema,
    "Apply typed edit operations to an app and save a new version.",
  ),
  "apps.saveDoc": method(
    AppsSaveDocInputSchema,
    AppsSaveDocResultSchema,
    "Save a complete updated AppDoc as a new version (used when finishing a working copy).",
  ),
  "apps.delete": method(
    z.object({ appId: AppIdSchema }),
    z.object({ deleted: z.boolean() }),
    "Soft-delete an app (synced across devices).",
  ),
  "apps.history": method(
    z.object({ appId: AppIdSchema, limit: z.number().int().min(1).max(500).default(100) }),
    z.object({ items: z.array(AppVersionSummarySchema) }),
    "List an app's version history in plain words, newest first.",
  ),
  "apps.version": method(
    z.object({ appId: AppIdSchema, versionId: AppVersionIdSchema }),
    z.object({ version: AppVersionSummarySchema, doc: AppDocSchema }),
    "Read a specific historical version of an app.",
  ),
  "apps.undo": method(
    z.object({ appId: AppIdSchema }),
    z.object({ summary: AppSummarySchema, doc: AppDocSchema, version: AppVersionSummarySchema }),
    "Undo the most recent change to an app by saving its parent snapshot as a new version.",
  ),
  "apps.goBack": method(
    z.object({ appId: AppIdSchema, versionId: AppVersionIdSchema, words: z.string().max(500).optional() }),
    z.object({ summary: AppSummarySchema, doc: AppDocSchema, version: AppVersionSummarySchema }),
    "Go back to any earlier version of an app without losing history.",
  ),
  "apps.bindSlot": method(
    z.object({ appId: AppIdSchema, slot: StudioConnectionIdSchema, connectionId: z.string().min(1).nullable() }),
    z.object({ slotBindings: z.record(z.string(), z.string()) }),
    "Remember (or clear) which local connection backs one of an app's connection slots.",
  ),
  "apps.dismissNews": method(
    z.object({ appId: AppIdSchema }),
    z.object({ summary: AppSummarySchema }),
    "Dismiss an app's 'What's new' update banner.",
  ),
  "apps.dismissNotice": method(
    z.object({ noticeId: z.string().min(1) }),
    z.object({ ok: z.literal(true) }),
    "Dismiss a notice about a company app that was turned off.",
  ),
  "apps.keep": method(
    z.object({
      name: z.string().trim().min(1).max(120).optional(),
      description: z.string().max(500).optional(),
      doc: AppDocSchema.optional(),
      chatUiId: ChatUiId.optional(),
    }).refine((v) => Boolean(v.chatUiId || (v.doc && v.name)), {
      message: "Provide chatUiId, or both name and doc.",
    }),
    z.object({ summary: AppSummarySchema, doc: AppDocSchema, version: AppVersionSummarySchema }),
    "Save a chat view as a permanent app ('Keep as app').",
  ),
  "apps.page": method(
    AppsPageInputSchema,
    AppsPageResultSchema,
    "Load live (or cached) data for one page of an app using the viewer's own connections.",
  ),
  "apps.action": method(
    AppsActionInputSchema,
    AppsActionResultSchema,
    "Run (or preview/confirm) an action in an app with once-per-press requestId protection.",
  ),
  "apps.autoPage": method(
    AppsAutoPageInputSchema,
    AppsAutoPageResultSchema,
    "Generate and load an automatic list, detail, or form page for any described record kind.",
  ),
  "apps.promoteAutoPage": method(
    z.object({ appId: AppIdSchema, connection: StudioConnectionIdSchema, resource: z.string().min(1).max(120), kind: z.enum(["list", "detail", "form"]) }),
    z.object({ summary: AppSummarySchema, doc: AppDocSchema, pageId: PageIdSchema }),
    "Convert an automatic record page into an editable page saved inside the app.",
  ),
  "apps.check": method(
    AppsCheckInputSchema,
    AppsCheckResultSchema,
    "Check an app statically (and optionally run live read-only sources) with one-line issues.",
  ),
  "apps.connections": method(
    z.object({ appId: AppIdSchema.optional(), doc: AppDocSchema.optional() }).default({}),
    AppsConnectionsResultSchema,
    "Inspect how an app's connection slots match the person's local connections and available servers.",
  ),
  "apps.recordHistory": method(
    z.object({ appId: AppIdSchema, connection: StudioConnectionIdSchema, resource: z.string().min(1).max(120), recordId: z.string().min(1).max(200), limit: z.number().int().min(1).max(200).default(50) }),
    z.object({ items: z.array(z.object({ id: z.string(), at: z.string(), by: z.string(), summary: z.string(), details: z.record(z.string(), z.unknown()).optional() })) }),
    "Fetch the change history of a record for a recordHistory part.",
  ),
  "apps.recordComments": method(
    z.object({ appId: AppIdSchema, connection: StudioConnectionIdSchema, resource: z.string().min(1).max(120), recordId: z.string().min(1).max(200), addText: z.string().trim().min(1).max(4000).optional() }),
    z.object({ items: z.array(z.object({ id: z.string(), at: z.string(), by: z.string(), text: z.string() })) }),
    "Read (or append to) comments on a record for a recordComments part.",
  ),
  "apps.flagIssue": method(
    z.object({ appId: AppIdSchema, title: z.string().trim().min(1).max(200), detail: z.string().max(4000).optional(), sourceId: z.string().optional(), componentId: ComponentIdSchema.optional() }),
    z.object({ issueId: z.string(), queuedForHub: z.boolean(), hubStatus: z.enum(["sent", "waiting", "no_hub"]).optional() }),
    "Report a broken source or page problem ('Tell the owner' / issue report).",
  ),
  "apps.catalogue": method(
    Empty,
    z.object({ items: z.array(HubCatalogueAppSchema), role: HubUserRoleSchema.nullable() }),
    "List apps available from the company catalogue on Helm Hub.",
  ),
  "apps.install": method(
    z.object({ hubAppId: HubAppIdSchema }),
    z.object({ summary: AppSummarySchema, doc: AppDocSchema, version: AppVersionSummarySchema }),
    "Install a company app from Helm Hub into this person's local apps.",
  ),
  "apps.sharePreview": method(
    z.object({ appId: AppIdSchema, pageId: PageIdSchema.optional() }),
    z.object({
      preview: z.string().nullable(),
      width: z.number().int().positive().optional(),
      height: z.number().int().positive().optional(),
      synthetic: z.literal(true),
    }),
    "Render a synthetic-data preview picture of an app before sharing it with the company (never includes live user records).",
  ),
  "apps.share": method(
    z.object({
      appId: AppIdSchema,
      name: z.string().trim().min(1).max(120).optional(),
      about: z.string().max(500).optional(),
      audience: z.enum(["everybody", "opt_in"]),
      words: z.string().max(500).optional(),
      frozenParts: z.enum(["omit", "include"]).optional(),
    }),
    z.object({ hubAppId: HubAppIdSchema, release: z.number().int().nonnegative(), state: z.enum(["waiting", "live"]), message: z.string() }),
    "Share an app (or a new version of it) with the company on Helm Hub.",
  ),
  "apps.updateCheck": method(
    z.object({ appId: AppIdSchema.optional(), force: z.boolean().optional() }).default({}),
    z.object({ checked: z.number().int().nonnegative(), updated: z.array(AppIdSchema), conflicts: z.array(AppIdSchema) }),
    "Check Helm Hub for newer releases of installed company apps and merge them cleanly.",
  ),
  "apps.resolveConflict": method(
    z.object({ appId: AppIdSchema, answers: z.array(ConflictResolutionAnswerSchema).min(1) }),
    z.object({ summary: AppSummarySchema, doc: AppDocSchema, version: AppVersionSummarySchema, remainingConflicts: z.array(ConflictSchema) }),
    "Apply the person's answers to one or more merge conflicts on an app and remember them.",
  ),
  "company.setup.status": method(
    Empty,
    CompanySetupStatusSchema,
    "Read the person's company setup status, first-steps checklist, synced items, and recent news.",
  ),
  "company.setup.sync": method(
    z.object({ agreed: z.array(z.string()).default([]) }).default({ agreed: [] }),
    z.object({ status: CompanySetupStatusSchema, updatedCount: z.number().int().nonnegative(), conflictCount: z.number().int().nonnegative(), needsAgreement: z.array(z.string()).optional() }),
    "Sync and merge the latest company setup release from Helm Hub.",
  ),
  "company.setup.goBack": method(
    z.object({ kind: SetupItemKindSchema, itemId: z.string().min(1), release: z.number().int().nonnegative().optional(), agreed: z.array(z.string()).default([]).optional() }),
    z.object({ ok: z.literal(true), status: CompanySetupStatusSchema }),
    "Restore a company setup item to an earlier release or local state.",
  ),
  "company.setup.resolveConflict": method(
    z.object({ kind: SetupItemKindSchema, itemId: z.string().min(1), answers: z.array(ConflictResolutionAnswerSchema).min(1), agreed: z.array(z.string()).default([]).optional() }),
    z.object({ ok: z.literal(true), remainingConflicts: z.array(ConflictSchema), status: CompanySetupStatusSchema }),
    "Resolve a conflict on a non-app company setup item and remember the answer.",
  ),
  "company.setup.give": method(
    z.object({ kind: SetupItemKindSchema, itemId: z.string().min(1), who: z.enum(["everybody", "role"]).default("everybody"), role: z.string().optional(), must: z.boolean().default(false), locked: z.array(z.string()).default([]), words: z.string().max(500).optional() }),
    z.object({ ok: z.literal(true), release: z.number().int().nonnegative(), words: z.string() }),
    "Give one of an admin's or editor's local items to everybody in the company setup (secrets stripped).",
  ),
  "company.setup.releases": method(
    z.object({ limit: z.number().int().min(1).max(100).default(25) }).default({ limit: 25 }),
    z.object({ releases: z.array(z.object({ number: z.number().int().nonnegative(), at: z.string(), author: z.string(), words: z.string(), itemCount: z.number().int().nonnegative() })) }),
    "List recent company setup releases from Helm Hub.",
  ),
  "company.approvals.list": method(
    Empty,
    z.object({ items: z.array(HubApprovalItemSchema) }),
    "List shared apps waiting for admin approval on Helm Hub.",
  ),
  "company.approvals.decide": method(
    z.object({ id: z.string().min(1), approve: z.boolean(), word: z.string().max(500).optional(), trustAuthor: z.boolean().optional() }),
    z.object({ ok: z.literal(true), state: z.enum(["live", "rejected"]) }),
    "Approve or decline a waiting company app release on Helm Hub.",
  ),
  "chats.uis": method(
    z.object({
      threadId: ThreadId.optional(),
      ids: z.array(ChatUiId).max(500).optional(),
      /** Resolve >64 KB payloads from the attachment store (default true). */
      includePayloads: z.boolean().default(true),
    }).refine((p) => Boolean(p.threadId || p.ids?.length), { message: "Provide threadId or ids." }),
    z.object({ items: z.array(ChatUi) }),
    "Fetch immutable inline UI snapshots for a chat or by UI id (resolving >64 KB payloads from the attachment store).",
  ),
  "chats.uiAction": method(
    z.object({
      uiId: ChatUiId,
      action: z.string().trim().min(1).max(128),
      arguments: z.record(z.string(), z.unknown()).default({}),
      /** Set only by Helm's parent confirmation dialog after the person clicks Confirm. */
      confirmed: z.boolean().default(false),
    }),
    z.discriminatedUnion("status", [
      z.object({
        status: z.literal("confirm_required"),
        summary: z.object({
          action: z.string(),
          server: z.string(),
          tool: z.string(),
          toolTitle: z.string().optional(),
          description: z.string().optional(),
          arguments: z.record(z.string(), z.unknown()),
          readOnly: z.literal(false),
        }),
      }),
      z.object({
        status: z.literal("ok"),
        result: z.unknown(),
      }),
    ]),
    "Invoke an action declared on an inline chat UI (or an MCP App's app-visible tool). Always checks chat permissions and returns confirm_required with Helm's own summary for non-read-only actions until confirmed.",
  ),
  "chats.export": method(
    z.object({
      threadId: ThreadId,
      /** Include collapsed step summaries (default false for clean human Markdown). */
      includeTools: z.boolean().default(false),
      /** Redact detected credentials (default true). */
      redact: z.boolean().default(true),
    }),
    z.object({
      threadId: ThreadId,
      title: z.string(),
      markdown: z.string(),
    }),
    "Export a chat conversation as clean Markdown (ordered text, citations, attachments, and inline UI fallbacks; no raw XML).",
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
      includeNotices: z.boolean().optional(),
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
      /** Run this chat only on that computer. A chat with a parent takes the parent's when this is missing. Not for a `task_thread`: use `threads.setPod`. */
      pinnedPodId: PodId.optional(),
      /** Like `pinnedPodId`, but without waiting for it: another computer runs the chat while that one is away. */
      firstPodId: PodId.optional(),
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
       * When the thread's agent is mid-run: `steer` (default for the owner) delivers the message as soon as that
       * ends nothing the agent has going; `followup` queues a run that starts after the active one finishes.
       */
      delivery: MessageDelivery.optional(),
      from: From,
      timezone: OwnerTimezone,
    }).refine((p) => p.content.length > 0 || p.attachments.length > 0, { path: ["content"], message: "Write a message or attach a file" }),
    z.object({ message: ThreadMessage, runId: RunId.optional(), /** True when the message went to the already-active run (steered) instead of waking a new one. */
      steered: z.boolean().optional(),
      /**
       * The agent can take nothing in this turn, and interrupting it would end this work. The message waits for it: `runId` is
       * the queued run that answers it. "Stop and send now" is `runs.cancel` of the thread's running run.
       */
      waitsFor: z.array(RunWork).optional() }),
    "Post a message to a thread and optionally wake its agent. While a run is active the owner's message steers it by default (`delivery: \"followup\"` queues it after the run instead). It never ends a command the agent has running: when the agent cannot take it before that is done, it waits, and `waitsFor` names the work.",
  ),
  "threads.changes": method(
    z.object({
      /** What the client already holds, as `cursor` returned it, from this pod or any other of the same mesh. */
      cursor: SyncCursor.optional(),
      /** How many op log entries one page may cover. */
      limit: z.number().int().min(1).max(5000).default(2000),
      toolPreviewChars: ToolPreviewChars,
      toolBudgetChars: z.number().int().nonnegative().optional(),
    }),
    z.object({
      /** The cursor was missing or is not from this mesh: `threads` and `runs` are the newest ones and replace what the client holds. */
      full: z.boolean(),
      threads: z.array(Thread),
      messages: z.array(ThreadMessage),
      runs: z.array(AgentRun),
      /** What the client holds once it stored this page. */
      cursor: SyncCursor,
      more: z.boolean(),
      /**
       * Pods whose op log this pod has less of than the cursor says, with how much it has. When there are any, a thread or
       * run here can be older than the client's copy.
       */
      behind: SyncCursor,
    }),
    "Threads, messages and runs changed since a cursor, in pages. The cursor counts op log entries per pod, so it stays valid across restarts and on every pod of the mesh. Without one: the newest threads and runs, whose messages `threads.messages` has.",
  ),
  "threads.search": method(
    z.object({
      query: z.string().trim().min(1).max(200),
      limit: z.number().int().min(1).max(30).default(12),
    }),
    z.object({ items: z.array(ThreadSearchHit) }),
    "Search chats by title and message contents (every query word must match). One hit per thread, newest first, with the best matching message and a short redacted excerpt.",
  ),
  "threads.find": method(
    z.object({
      threadId: ThreadId,
      query: z.string().trim().min(1).max(200),
      limit: z.number().int().min(1).max(200).default(100),
    }),
    z.object({ items: z.array(ThreadFindHit), total: z.number().int().nonnegative() }),
    "Find matching messages within a single chat (including messages not loaded yet), ordered oldest to newest.",
  ),
  "threads.editMessage": method(
    z.object({
      threadId: ThreadId,
      messageId: MessageId,
      content: z.string().trim().min(1).max(200_000),
      wake: z.boolean().default(true),
    }),
    z.object({ message: ThreadMessage, runId: RunId.optional() }),
    "Edit the owner's last message in a chat while keeping previous versions readable, and optionally send it again.",
  ),
  "threads.markRead": method(z.object({ threadId: ThreadId }), Ok, "Reset unread count."),
  "threads.markUnread": method(z.object({ threadId: ThreadId }), Ok, "Mark an active thread as unread."),
  "threads.rename": method(
    z.object({ threadId: ThreadId, title: z.string().trim().max(200) }),
    z.object({ thread: Thread }),
    "Rename a thread, keeping its last-activity time.",
  ),
  "threads.archive": method(z.object({ threadId: ThreadId }), Ok, "Archive a thread (also clears its unread count)."),
  "threads.unarchive": method(
    z.object({ threadId: ThreadId }),
    z.object({ thread: Thread }),
    "Restore an archived thread to active, keeping its last-activity time.",
  ),
  "threads.setPod": method(
    z.object({ threadId: ThreadId, podId: PodId.nullable(), /** False: on that computer while it is there, else on another one. */ only: z.boolean().default(true) }),
    z.object({ thread: Thread }),
    "Run a chat only (or first) on one computer, or (`podId: null`) let the owner's order decide. A turn that is already queued or running stays where it is.",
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
      triggerId: TriggerId.optional(),
      /** A status this version does not know matches no run: the apps of older releases still ask for "waiting_decision". */
      status: z.array(AgentRunStatus.optional().catch(undefined)).transform((all) => all.filter((status) => status !== undefined)).optional(),
    }),
    pageOut(AgentRun),
    "List agent runs.",
  ),
  "runs.cancel": method(z.object({ runId: RunId }), z.object({ run: AgentRun }), "Cancel a run."),
  "runPlacement.get": method(Empty, z.object({ placement: RunPlacement }), "Read the order of computers that take a turn."),
  "runPlacement.set": method(z.object({ placement: RunPlacement }), z.object({ placement: RunPlacement }), "Set the order of computers that take a turn."),

  /* quiet time */
  "quietTime.get": method(Empty, z.object({ config: QuietTimeConfig }), "Read quiet-time settings."),
  "quietTime.set": method(z.object({ config: QuietTimeConfig }), z.object({ config: QuietTimeConfig }), "Update."),

  /* memory */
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

  /* connectors */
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
      /** Every computer of this account, with this one: the pods above, and those only the Hub connects. */
      computers: z.array(RunComputer),
      /** Known facts per computer (`podId` → facts), including Hub-only computers. */
      computerFacts: z.record(z.string(), ComputerFacts).optional(),
    }),
    "List known pods.",
  ),
  "mesh.cursor": method(Empty, z.object({ cursor: SyncCursor }), "How much of every pod's op log this pod holds, to tell which pod has the newest data."),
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
/* Live stream (WebSocket frames)                                           */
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
  /** Canonical interleaved order matching `ThreadMessage.order` (derived from `text` and `tools` when omitted). */
  order: MessageOrder.optional(),
  /** Inline UIs created during this live reply. */
  uis: z.array(ChatUi).optional(),
});
export type LiveMessage = z.infer<typeof LiveMessage>;

export const HelmStreamEvent = z.discriminatedUnion("type", [
  z.object({ type: z.literal("task.created"), task: Task }),
  /** Helm Hub does not take this computer's key any more; `message` says why. */
  z.object({ type: z.literal("hub.signed_out"), message: z.string() }),
  /** Plain-English notice from Hub sync (e.g. a local workspace file kept alongside the Hub's copy). */
  z.object({ type: z.literal("hub.notice"), message: z.string(), place: z.enum(["hub", "automations"]).optional() }),
  /** `byRunId`: the turn whose tool made the change. Not for changes of another pod. */
  z.object({ type: z.literal("task.updated"), task: Task, changed: z.array(z.string()), byRunId: RunId.optional() }),
  z.object({ type: z.literal("breadcrumb.added"), breadcrumb: Breadcrumb }),
  z.object({ type: z.literal("thread.created"), thread: Thread }),
  z.object({ type: z.literal("thread.updated"), thread: Thread }),
  z.object({ type: z.literal("message.created"), message: ThreadMessage }),
  z.object({ type: z.literal("message.updated"), message: ThreadMessage }),
  /** An inline UI snapshot was created for a chat (from `helm_show` or an MCP App result). */
  z.object({ type: z.literal("message.ui"), ui: ChatUi }),
  /** Incremental assistant text while a run streams; finalized by `message.created`. */
  z.object({
    type: z.literal("message.delta"),
    threadId: ThreadId,
    runId: RunId,
    messageId: MessageId,
    delta: z.string(),
    /** UTF-16 character offset in this message's streamed text where `delta` starts. */
    offset: z.number().int().nonnegative().optional(),
    /** Index in the message's `order` array where this text belongs. */
    partIndex: z.number().int().nonnegative().optional(),
  }),
  /**
   * Live tool call state while a run streams (created, input updated,
   * finished). Upserted by `toolCall.id` under the same `messageId` as `message.delta`;
   * finalized by `message.created` (or the run reaching a terminal status).
   */
  z.object({
    type: z.literal("message.tool_call"),
    threadId: ThreadId,
    runId: RunId,
    messageId: MessageId,
    toolCall: ToolCall,
    /** UTF-16 characters of this message's text emitted before this tool call started. */
    at: z.number().int().nonnegative().optional(),
    /** Index in the message's `order` array where this tool call sits. */
    partIndex: z.number().int().nonnegative().optional(),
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
  /** Made, changed or deleted. Ask for the list again. */
  z.object({ type: z.literal("trigger.updated"), triggerId: TriggerId }),
  z.object({ type: z.literal("run.started"), run: AgentRun }),
  z.object({ type: z.literal("run.updated"), run: AgentRun }),
  z.object({
    type: z.literal("run.finished"),
    run: AgentRun,
    /** Finished notification text from helmd (`Reply ready · …`, `Agent run failed: …`, `Missed: …`). */
    noticeText: z.string().optional(),
  }),
  /**
   * Runs this pod holds still until the Hub says whether they are still its own. Always the whole list; empty: none. Also sent to every new subscriber while there are any.
   */
  z.object({ type: z.literal("run.checking"), runIds: z.array(RunId) }),
  /** A computer came or went. Always the whole list, as in `mesh.pods.list`. */
  z.object({ type: z.literal("run.computers"), computers: z.array(RunComputer) }),
  z.object({ type: z.literal("memory.matter.updated"), matter: Matter }),
  z.object({ type: z.literal("connector.status"), connectorId: ConnectorId, status: ConnectorStatus }),
  z.object({ type: z.literal("pod.status"), podId: PodId, status: PodStatus }),
  /** Chunked op-log sync progress with one peer (throttled; always sent on phase changes). */
  z.object({ type: z.literal("mesh.sync.progress"), progress: PeerSyncProgress }),
  /** Fired when a one-time pairing ticket is redeemed by a phone or computer. */
  z.object({
    type: z.literal("mesh.ticket.used"),
    ticketId: z.string(),
    deviceId: z.string(),
    deviceName: z.string(),
    kind: PairTicketKind,
  }),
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
  z.object({ type: z.literal("desktop.show_tab"), requestId: z.string(), tab: z.string() }),
  z.object({ type: z.literal("heartbeat") }),
]);
export type HelmStreamEvent = z.infer<typeof HelmStreamEvent>;

/** Topic = prefix before the first dot (`task`, `run`, `message`, ...). */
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
