import { registerSelfConfigTools } from "./agents/self-config-tools";
import { registerAutomationAndHubTools } from "./agents/automation-tools";
import { registerChatUiTools } from "./agents/chat-ui-tools";
import { registerAppTools } from "./agents/app-tools";
import { registerTriggerTools } from "./agents/trigger-tools";
import { registerWaitTool } from "./continuity/wait-tool";
import { mcpServerInventory } from "./agents/mcp-access";
import { HubClient, redactSecrets } from "./hub/client";
import { HubEventRouter } from "./hub/event-router";
import { HubSyncRelay } from "./hub/sync-relay";
import { readStoredHubCliCredentials, renewHubKey } from "./hub/cli-hub";
import { keepToolsOnHub, setupHubKeys } from "./hub/tool-config";
import {
  claimNewFile,
  listWorkspaceDirectory,
  normalizeRelativePosixPath,
  resolveSafeLocalPath,
  saveFile,
} from "./files/cloud-folder-sync";
import { AutomationRunner } from "./automations/runner";
import { AutomationStore } from "./automations/store";
import { AppsService } from "./apps";
import { AppLookService } from "./apps/look";
import { AutoCorrector } from "./events/auto-correct";
import { diagnostics } from "./events/diagnostics";
import { SecretRequestManager } from "./secrets/secret-requests";
import {
  createRpcHandlers, HELM_CORE_VERSION, HelmCore, HelmError, settingKeyOfOp,
  type HelmCoreOptions, type RpcContext,
} from "@helm/core";
import {
  type AcpAgentInfo,
  AndroidControlEvent,
  type ArdiaMessage,
  ClientId,
  ClientUpdateRegistration,
  ComputerFacts,
  DEFAULT_MAIN_AGENT_ID,
  DIRECT_PROVIDER_MODELS,
  type DaemonSystemOutput,
  HUB_SETTING_KEY,
  type HubMeshPeer,
  POD_FACTS_SETTING_PREFIX,
  PeerUpdateRequest,
  RUN_POD_SETTING_PREFIX,
  UpdateRelayPath,
  encodePairCode,
  encodePhonePairUri,
  normalizePodUrl,
  PairExchangeInput,
  PairExchangeResult,
  parsePairCode,
  parsePhonePairInput,
  resolveComputerFacts,
  type PairedDevice,
  type PairTicketKind,
  type PodId,
  type PodNode,
  HelmClientFrame,
  MAX_CLIP_UPLOAD_BYTES,
  MAX_SYNC_FILE_BYTES,
  APP_KEY_HEADER,
  HUB_RUN_BEAT_PATH,
  HUB_RUN_CLAIM_PATH,
  PROTOCOL_VERSION,
  computerProof,
  sanitizeOutboundAppText,
  toolValueBudget,
  type HelmServerFrame,
  type HelmStreamEvent,
  type HubStatus,
  type ModelConfig,
  type RpcHandlers,
  type MeshSyncStats,
} from "@helm/protocol";
import type { Server, ServerWebSocket } from "bun";
import { Hono, type Context } from "hono";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { arch, networkInterfaces, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { HARNESS_LABEL, HARNESS_SETUP, HarnessAccess, hubSupportsHarness, type Harness } from "./acp/access";
import { ANTIGRAVITY_PROXY_PREFIX, AntigravityHubProxy } from "./acp/antigravity-proxy";
import { discoverAcpAgents } from "./acp/discover";
import { runTiming, RunContinuity, type RunTiming } from "./continuity";
import { Computers, harnessRuns } from "./continuity/computers";
import { CheckpointStore } from "./continuity/store";
import type { RunHub } from "./continuity/hub-link";
import { AcpModelRegistry } from "./acp/models";
import { chooseMainAgentModel, modelForTurn } from "./agents/default-agent";
import { cloudPodSection } from "./agents/cloud-pod";
import { AgentRuntime, isSystemInternalEvent, LIVE_TOOL_BUDGET_CHARS } from "./agents/runtime";
import { ToolRegistry } from "./agents/tool-registry";
import { registerCoreTools } from "./agents/tools";
import { OldMemoryKeeper } from "./memory/old-memory";
import { MemoryWriter } from "./memory/writer";
import { AndroidCommandQueue } from "./android/command-queue";
import { authenticateMesh, authenticateOwnerInfo, bearerOf, isAllowedOrigin, isLoopbackAddress, isLoopbackHost, isOwnHelmdHost, type AuthSource, type CallerKind, type OwnerAuthResult } from "./auth";
import { CdpBrowserPod, type CdpTransport } from "./browser/cdp-browser";
import { WebAppsStore } from "./browser/web-apps";
import { ArdiaHub, BrowserError, RETIRED_EXTENSION, type HubSocket } from "./browser/ardia-hub";
import { BrowserRouteRequest, BrowserRouter } from "./browser/router";
import { HELMD_VERSION, httpUrl, isAutoHost, localConnectHost, resolveConfig, storeMeshToken, storeOwnerToken, type DaemonConfig, type DaemonConfigInput } from "./config";
import { ChatTitler } from "./agents/chat-titler";
import { InternalEvents } from "./events/internal-events";
import { GithubConnector } from "./events/connectors/github";
import { seedConnector } from "./events/connectors/config";
import { SlackConnector } from "./events/connectors/slack";
import { SlackSessionStore } from "./slack/session";
import { SlackWorkspaceClient, slackFilesDir } from "./slack/client";
import { LlmRouter, type LlmProvider } from "./llm/router";
import { McpServer } from "./mcp/server";
import { createMeshAwareMcpFetch, handleMeshMcpProxy, MESH_MCP_PROXY_PATH, MeshMcpProxyRejected } from "./mesh/mcp-proxy";
import { MeshPeerStore } from "./mesh/peer-store";
import { hashPairingKey, PairingRateLimiter, PairingStore, REPLICATED_REVOKED_PREFIX, type PairingRateLimitOptions } from "./mesh/pairing";
import { SharedPodConfigStore } from "./mesh/shared-pod-config";
import {
  HeartbeatBody,
  isLoopbackUrl,
  MeshPeerError,
  SIGNATURE_HEADER,
  signBody,
  SyncManager,
  verifyBody,
  type SyncTuning,
} from "./mesh/sync-manager";
import { detectTailscaleIpv4 } from "./mesh/tailscale";
import { checkCallerRouteAccess, type DeclaredRouteKey } from "./rpc/access";
import { handleRpc } from "./rpc/daemon-rpc";
import { Triggers, type Desk } from "./triggers";
import { TriggerEvents } from "./triggers/events";
import { SecretStore } from "./secrets";
import { handleMeshSecrets, MESH_SECRETS_PATH } from "./mesh/secrets-sync";
import { AUTOMATIONS_MESH_SETTING_PREFIX } from "./automations/mesh-sync";
import { EventHub, matchesTopics, type EventFrame } from "./stream/event-hub";
import { enrichStreamEvent } from "./stream/notices";
import { McpClientManager } from "./tools/mcp-client";
import { MCP_OAUTH_CALLBACK_PATH, McpOAuthManager } from "./tools/mcp-oauth";
import { CliRunner } from "./tools/cli-runner";
import { abortableReadableStream, raceAbort } from "./util/abort-stream";
import { DEFAULT_MAX_BODY_BYTES, limitBody, readJson } from "./util/body-limit";
import { randomToken, safeEqual } from "./util/crypto";
import { compressReply } from "./util/compress-reply";
import { lockDataFolder } from "./util/data-folder-lock";
import { escapeHtml } from "./util/html";
import { createLogger, errorMessage, type Logger } from "./util/log";
import { createDaemonDiagLog, runtimeLabel, teeDiagLogger } from "./util/diag-log";
import { redactDiagText, type PodDiagnosticsBundle, type RotatingDiagLog } from "@helm/protocol";
import { T3CodeIntegration } from "./integrations/t3-code";
import { T3McpWatcher } from "./integrations/t3-mcp-watcher";
import { GithubPrWatcher } from "./integrations/github-pr-watcher";
import { DictationService, registerDictationTools } from "./dictation/service";
import { AttachmentStore, attachmentHeaders, AttachmentTooLargeError, MAX_ATTACHMENT_BYTES } from "./attachments/store";
import { ClipsService, ClipUploadError, registerClipsTools } from "./clips/service";
import { inspectChat, registerDebugTools } from "./debug/chat-debug";
import { gzipJson, isCompressible, isLocalCaller } from "./util/rpc-gzip";
import { AppLink, AppLinkError, isOwnPage, type LinkSocket } from "./desktop/app-link";
import { webFile } from "./util/web-files";
import { UpdateInstaller, type InstallerHooks } from "./updates/installer";
import { ReleaseClient } from "./updates/release-client";
import { UpdateManager } from "./updates/update-manager";

export interface HelmDaemonOptions {
  config?: DaemonConfigInput;
  env?: Record<string, string | undefined>;
  /** Bring your own core (tests); otherwise one is opened at `config.dbPath`. */
  core?: HelmCore;
  coreOptions?: Omit<HelmCoreOptions, "path">;
  /** Override / add LLM providers by id (e.g. `{ anthropic: new MockLlmProvider(...) }`). */
  llmProviders?: Record<string, LlmProvider>;
  /** fetch used for LLM, Slack, MCP-over-HTTP and mesh calls. */
  fetch?: typeof fetch;
  cdpBrowser?: CdpBrowserPod;
  cdpTransport?: CdpTransport;
  /** Memory Writer settle debounce per thread (default 30s). */
  memoryWriterSettleMs?: number;
  /** Wait after the last synced row of old memory before it is copied (default 5s). */
  oldMemorySettleMs?: number;
  /** How long to wait for a helmd that still holds the data folder (one that is being replaced). Default 10 s. */
  folderWaitMs?: number;
  slackWebSocket?: typeof WebSocket;
  logger?: Logger;
  /** Start background loops (mesh sync, triggers, Slack socket mode). Default true. */
  background?: boolean;
  /** This machine's Tailscale IPv4 (default: network interfaces, then `tailscale ip -4`). Injected by tests. */
  detectTailscaleIp?: () => Promise<string | undefined>;
  /**
   * `auto` mode's background Tailscale watcher (binds a late-arriving tailnet IP).
   * Default: every 5 s for 2 minutes, then every 30 s. `false` disables it.
   */
  tailscaleWatch?: false | { fastMs?: number; slowMs?: number; fastWindowMs?: number };
  /** Backfill chunk sizes / progress pacing (tests shrink these). */
  meshSync?: Partial<SyncTuning>;
  /** How long `mesh.add_peer` waits for the initial backfill before returning `syncing: true` (default 2000 ms). */
  addPeerWaitMs?: number;
  updateInstaller?: InstallerHooks;
  /**
   * Seed the Main agent + catch-all routing rule on a pod with no agents
   * (default true; `HELM_SEED_MAIN_AGENT=0` also disables it).
   */
  seedMainAgent?: boolean;
  /** Model for the seeded Main agent (default: detected ACP harness, else the Anthropic API). */
  mainAgentModel?: ModelConfig;
  /** PATH lookup used for Hub Master Template harness checks (default `Bun.which`; tests inject). */
  which?: (command: string) => string | null | undefined;
  /** Override GitHub REST API base URL for `GithubPrWatcher` (tests). */
  githubApiBaseUrl?: string;
  /** Override `gh auth token` lookup for `GithubPrWatcher` (tests). */
  readGhToken?: () => Promise<string | undefined>;
  /**
   * Find out which harnesses are installed and signed in, and tell the other pods. Runs each installed harness to ask
   * it, so only the real daemon turns it on. Default false.
   */
  probeHarnesses?: boolean;
  /** Report an unhandled HTTP handler error (5xx) to crash reporting (`observability.ts`). */
  reportError?: (error: unknown, context: { method: string; path: string }) => void;
  /** How often this pod beats, and when it takes over (tests shorten these). Given: also without `background`. */
  runTiming?: Partial<RunTiming>;
  /** Test-only: allow loopback `advertiseUrl`s in Hub automatic mesh discovery. */
  allowLoopbackHubMesh?: boolean;
  /** Override one-time pairing ticket TTL in ms (default 10 minutes; tests shorten this). */
  pairingTicketTtlMs?: number;
  /** Override wrong-guess rate limit / slowdown settings on `/api/pair/exchange` (tests). */
  pairingRateLimit?: PairingRateLimitOptions;
  /** Override wall clock in ms (tests). */
  now?: () => number;
}

/** Hard ceiling for how long a retired ownerToken may keep serving a pre-rotation local CLI turn on `/mcp`. */
const RETIRED_MCP_GRACE_MAX_MS = 2 * 60 * 60 * 1000;

/** One bound `Bun.serve` listener. */
export interface DaemonListener {
  /** Address passed to `Bun.serve` (`127.0.0.1`, the Tailscale IP, or an explicit `HELM_HOST`). */
  host: string;
  port: number;
  url: string;
  kind: "loopback" | "tailnet" | "explicit";
}

type WsData =
  /** `local`: from this computer. */
  | { kind: "events"; local: boolean; callerKind?: CallerKind; authSource?: AuthSource; deviceId?: string; topics?: Set<string>; unsub?: () => void; client?: ClientUpdateRegistration; backlog?: EventBacklog }
  | { kind: "ardia" }
  /** Helm's former Chrome extension. */
  | { kind: "retired" }
  | { kind: "desktop" };

/** Events a socket still has to be sent before live ones: a replay goes out only as fast as the client reads it. */
interface EventBacklog {
  /** Oldest first. Replayed frames are serialised when sent; live ones that arrived meanwhile share the publish's text. */
  queue: (EventFrame | string)[];
  /** Characters of live text waiting in `queue`. */
  liveChars: number;
}

export const CLIP_UPLOAD_PATH = "/api/clips/upload";

/** Most a socket may have waiting (Bun's default). Past it `ws.send` drops the message and returns 0. */
const WS_BACKPRESSURE_LIMIT = 16 * 1024 * 1024;
/** A backlog tops the socket up to this much, leaving the rest of the limit for live events and RPC results. */
const WS_BACKLOG_HIGH_WATER = 1024 * 1024;

/** Longest silence on an HTTP connection. Bun also closes one whose body arrives very slowly: see `readJson`. */
const HTTP_IDLE_SEC = 120;

type Env = { Variables: Record<string, never>; Bindings: { ip?: string; allowSecretWait?: () => void; bodyArriving?: () => void } };

const HEARTBEAT_MS = 25_000;
/** How soon other pods learn that somebody signed in to a harness here, or out of it. */
const HARNESS_CHECK_MS = 2 * 60_000;
/** Automation run history older than this is pruned daily… */
const AUTOMATION_RUN_RETENTION_MS = 30 * 24 * 60 * 60_000;
/** …except each automation's newest runs, however old. */
const AUTOMATION_RUNS_KEPT = 50;

const DISK_FULL_MESSAGE = "This computer's disk is full. Free up some space and try again.";

function isDiskFullError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code === "ENOSPC" || code === "EDQUOT" || code === "SQLITE_FULL") return true;
  const msg = errorMessage(error);
  return /\b(?:ENOSPC|EDQUOT|SQLITE_FULL)\b|no space left on device|disk is full/i.test(msg);
}

/**
 * helmd: one Bun process per pod serving the canonical RPC API, live event
 * stream (WebSocket), MCP server, Android companion, Ardia plugin, webhooks,
 * and the mesh, on top of the embedded `@helm/core`.
 */
export class HelmDaemon {
  readonly config: DaemonConfig;
  readonly logger: Logger;
  /** Local rotating, redacted diagnostic log (`<dataDir>/logs/helmd.jsonl`); `logger` info+ lines are teed into it. */
  readonly diag: RotatingDiagLog;
  readonly core: HelmCore;
  readonly hub: EventHub;
  readonly secrets: SecretStore;
  readonly llm: LlmRouter;
  readonly tools: ToolRegistry;
  readonly t3Code: T3CodeIntegration;
  /** Background `t3_thread_wait` watcher for T3 Code MCP runs (wakes the originating Helm thread). */
  readonly t3McpWatcher: T3McpWatcher;
  readonly dictation: DictationService;
  readonly clips: ClipsService;
  /** Files attached to chat messages (`<dataDir>/attachments`; a temp dir for in-memory pods). */
  readonly attachments: AttachmentStore;
  readonly runtime: AgentRuntime;
  /** Turns that go on when a computer sleeps or stops. */
  readonly continuity: RunContinuity;
  /** Which computers can run which harnesses and folders. */
  private readonly computers: Computers;
  /** Which login each harness runs with, and which harnesses can run here. */
  readonly antigravityProxy: AntigravityHubProxy;
  readonly harnessAccess: HarnessAccess;
  /** Live model / effort discovery for local ACP harnesses (`acp.models`). */
  readonly acpModels: AcpModelRegistry;
  /** Background Memory Writer: distills finished conversations and inbound events into Matters. */
  readonly memoryWriter: MemoryWriter;
  /** Copies what older versions remembered, also when another computer still sends some. */
  readonly oldMemory: OldMemoryKeeper;
  /** Summarizes new side chats' placeholder titles after the first owner message (`chat_title`). */
  readonly chatTitler: ChatTitler;
  readonly triggerEvents: TriggerEvents;
  readonly internalEvents: InternalEvents;
  readonly slack: SlackConnector;
  /** Owner's Slack browser session (pod-local secret) + bot-token fallback for the native `slack_*` tools. */
  readonly slackSession: SlackSessionStore;
  readonly slackWorkspace: SlackWorkspaceClient;
  readonly github: GithubConnector;
  /** First-party GitHub PR watcher & shared webhook/poll event delivery pipeline. */
  readonly githubPrWatcher: GithubPrWatcher;
  /** What the triggers may ask about computers. */
  readonly desk: Desk;
  /** Schedules, reminders and events that start Helm. */
  readonly triggers: Triggers;
  readonly mesh: SyncManager;
  readonly updates: UpdateManager;
  readonly meshPeers: MeshPeerStore;
  readonly pairingStore: PairingStore;
  readonly pairingRateLimiter: PairingRateLimiter;
  private readonly deviceSockets = new Map<string, Set<ServerWebSocket<WsData>>>();
  private readonly deviceControllers = new Map<string, Set<AbortController>>();
  /** Open `/ws` and `/ws/events` sockets authenticated with this computer's `ownerToken` (closed immediately on main-key rotation). */
  private readonly ownerTokenSockets = new Set<ServerWebSocket<WsData>>();
  /** Active HTTP requests authenticated with `ownerToken` (aborted immediately on main-key rotation, excluding the rotation request itself). */
  private readonly ownerTokenControllers = new Set<AbortController>();
  /**
   * Per-rotation grace entries for turns that were ALREADY `running` inside a local CLI child process
   * started by Helm at rotation time. Bounded to 2 hours max, pruned as soon as the process exits or
   * the turn leaves `running`, scoped strictly to that turn's own thread/task, and cleared on restart.
   */
  private readonly retiredMcpGraces: { oldToken: string; expiresAt: number; runsByThread: Map<string, Map<string, number>> }[] = [];
  /** Every computer returned by Hub's `/api/mesh/announce` (including Hub-only cloud containers without `advertiseUrl`). */
  private readonly hubMeshPeers = new Map<string, HubMeshPeer>();
  /** `<dataDir>/pods.json`, shared with Desktop on this machine. */
  readonly sharedPods: SharedPodConfigStore;
  readonly ardiaHub: ArdiaHub;
  readonly appLink: AppLink;
  readonly webApps: WebAppsStore;
  readonly cdpBrowser: CdpBrowserPod;
  /** Blood Browser (`HELM_PUBLIC_BROWSER_URL`), for signed-out public pages. */
  readonly publicBrowser?: CdpBrowserPod;
  readonly browser: BrowserRouter;
  readonly android: AndroidCommandQueue;
  readonly secretRequests: SecretRequestManager;
  readonly autoCorrector: AutoCorrector;
  readonly mcpClients: McpClientManager;
  /** OAuth 2.1 sign-in + token store for remote MCP servers. */
  readonly mcpOAuth: McpOAuthManager;
  readonly cli: CliRunner;
  readonly mcpServer: McpServer;
  /** Git-backed Deterministic Automations workspace (`<dataDir>/workspace`). */
  readonly automationStore: AutomationStore;
  readonly automationRunner: AutomationRunner;
  /** Unified Apps store, runtime, and Hub/company setup service (A1/A3/A4). */
  readonly apps: AppsService;
  /** Headless screenshot & layout inspection service for `helm_app_look` (A8). */
  readonly appLook: AppLookService;
  /** Helm Hub client (identity, event queue, telemetry, proxies). Not to be confused with `hub` (the event stream). */
  readonly hubClient: HubClient;
  /** Hub data sync relay (OpLog, AES-256-GCM encrypted secrets, chat attachments, and ~/Helm/Cloud). */
  readonly hubSync: HubSyncRelay;
  /** Hands what the webhooks at Helm Hub took in to chats, tasks and triggers. */
  readonly hubEventRouter: HubEventRouter;
  readonly rpcHandlers: RpcHandlers<RpcContext>;
  readonly app: Hono<Env>;
  /** Primary listener (loopback in `auto` mode, else the explicit `HELM_HOST`). */
  private server?: Server<WsData>;
  /** Every bound listener, primary first (`auto` mode adds the Tailscale one). */
  private servers: { server: Server<WsData>; host: string; kind: DaemonListener["kind"] }[] = [];
  /** Why the Tailscale listener could not bind, if it failed. */
  private tailnetBindError?: string;
  private readonly ownsCore: boolean;
  /** Held from before the database is opened until it is closed: one helmd per data folder. */
  private readonly folder?: { release(): void };
  private readonly unsubs: (() => void)[] = [];
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private harnessTimer?: ReturnType<typeof setInterval>;
  private harnessChecking?: Promise<void>;
  private harnessCheckAgain = false;
  private readonly toolFailures = new Map<string, string>();
  private retentionTimer?: ReturnType<typeof setInterval>;
  private readonly startedAt = Date.now();
  /** The commands of the company's template that the person agreed to in `helm hub login`, when this start took over a login made while helmd was not running. */
  private cliLoginAgreed?: readonly string[];
  private readonly streamId = crypto.randomUUID();
  private readonly env: Record<string, string | undefined>;
  private acpCache?: { at: number; agents: Promise<AcpAgentInfo[]> };
  /** `http://<tailscale-ip>:<port>` detected at startup when no advertise URL is configured. */
  private detectedAdvertiseUrl?: string;
  private tailscaleIp?: string;
  private tailscaleWatchTimer?: ReturnType<typeof setTimeout>;
  private tailscaleChecking = false;
  /** Serializes live mesh pairing changes (token adoption is all-or-nothing). */
  private pairing: Promise<unknown> = Promise.resolve();

  constructor(private readonly opts: HelmDaemonOptions = {}) {
    this.config = resolveConfig(opts.config, opts.env ?? process.env);
    const persistent = this.config.dbPath !== ":memory:";
    if (persistent || !opts.core) mkdirSync(this.config.dataDir, { recursive: true, mode: 0o700 });
    this.diag = createDaemonDiagLog(persistent ? this.config.dataDir : undefined);
    this.logger = teeDiagLogger(opts.logger ?? createLogger(this.config.logLevel), this.diag);
    this.ownsCore = !opts.core;
    this.folder = persistent && !opts.core ? lockDataFolder(this.config.dataDir, opts.folderWaitMs) : undefined;
    try {
      this.core = opts.core ?? new HelmCore({ ...opts.coreOptions, path: this.config.dbPath });
    } catch (error) {
      this.folder?.release();
      throw error;
    }
    this.oldMemory = new OldMemoryKeeper({
      core: this.core, dataDir: persistent ? this.config.dataDir : undefined, logger: this.logger, settleMs: opts.oldMemorySettleMs,
    });
    // The built-in worker skills (general, builder, browser) every pod ships with: idempotent seed ops.
    this.core.skills.seedBuiltins();
    this.hub = new EventHub();
    // Hidden `system_internal` threads (AgentRuntime.complete) never reach clients: no list rows, badges or notices.
    this.unsubs.push(this.core.subscribe((e) => {
      if (!isSystemInternalEvent(this.core, e)) this.hub.publish(enrichStreamEvent(this.core, e));
    }));

    const env = opts.env ?? process.env;
    this.env = env;
    this.secrets = new SecretStore(persistent ? join(this.config.dataDir, "secrets.json") : undefined, env, this.logger);
    const hubWatchers = new Set<() => void>();
    const notifyAntigravityHubChange = () => {
      for (const fn of [...hubWatchers]) fn();
    };
    this.antigravityProxy = new AntigravityHubProxy({
      baseUrl: () => `${httpUrl(localConnectHost(this.config.host), this.port)}${ANTIGRAVITY_PROXY_PREFIX}`,
      ownPorts: () => this.ownPorts(),
      fetch: opts.fetch,
      activeHub: () => {
        if (!this.hubClient || this.hubClient.agentMode() === "never") return undefined;
        const conn = this.hubClient.getActiveConnection();
        if (!conn || this.hubClient.isKeyRefused(conn.apiKey)) return undefined;
        return conn;
      },
      watchChanges: (onChange) => {
        hubWatchers.add(onChange);
        const unsubSecrets = this.secrets.subscribe((changed) => {
          onChange();
          const ref = this.hubClient?.getConfig().apiKeyRef ?? "";
          const secretName = ref.startsWith("secret:") ? ref.slice("secret:".length) : undefined;
          if (secretName && changed.has(secretName)) void this.checkHarnesses();
        });
        const unsubOplog = this.core.oplog.subscribe((entry) => {
          if (settingKeyOfOp(entry) === HUB_SETTING_KEY) {
            onChange();
          }
        });
        return () => {
          hubWatchers.delete(onChange);
          unsubSecrets();
          unsubOplog();
        };
      },
      onHubSignedOut: (message) => {
        void this.leaveCompany(message, { publishSignedOut: true }).catch(() => undefined);
      },
      logger: this.logger,
    });
    this.harnessAccess = new HarnessAccess({
      env, clientVersion: HELMD_VERSION, logger: this.logger,
      hub: {
        agentMode: () => this.hubClient.agentMode(),
        agentProvider: (type, maxAgeMs) => this.hubClient.agentProvider(type, maxAgeMs),
      },
      antigravityProxy: this.antigravityProxy,
      dataDir: this.config.dataDir,
      onRefused: () => void this.checkHarnesses(),
    });
    this.acpModels = new AcpModelRegistry({ access: this.harnessAccess, clientVersion: HELMD_VERSION, logger: this.logger });
    this.llm = new LlmRouter({
      secrets: this.secrets, fetch: opts.fetch, providers: opts.llmProviders,
      hub: {
        agentMode: () => this.hubClient.agentMode(),
        llmRoute: (provider) => this.hubClient.llmRoute(provider),
        refreshLlm: (maxAgeMs) => this.hubClient.refreshLlm(maxAgeMs),
        isHubKey: (value) => this.hubClient.isHubKey(value),
      },
    });
    // MCP + MCP OAuth traffic to a remote `http://host:port` that refuses the connection (T3 Code binds
    // 127.0.0.1 by default) is relayed transparently via a paired Helm pod's loopback on that host.
    const mcpFetch = createMeshAwareMcpFetch({
      baseFetch: opts.fetch ?? globalThis.fetch.bind(globalThis),
      getPeers: () => this.mesh ? {
        selfPodId: this.core.podId,
        pods: this.core.listPods().pods,
        peers: this.mesh.peerStates(),
        postToPeer: (url, path, body, timeoutMs) => this.mesh.postToPeer(url, path, body, timeoutMs),
      } : undefined,
      logger: this.logger,
    });
    this.mcpOAuth = new McpOAuthManager({
      // Ephemeral pods that still own a data dir (tests) keep tokens there too; it is 0600 either way.
      file: persistent || !opts.core ? join(this.config.dataDir, "mcp-oauth-tokens.json") : undefined,
      fetch: mcpFetch.fetch,
      // Resolved per flow, so an ephemeral port (0) is the bound one. The browser redirects here.
      redirectBaseUrl: () => httpUrl(localConnectHost(this.config.host), this.port),
      now: () => this.core.clock().getTime(),
      logger: this.logger,
    });
    this.mcpClients = new McpClientManager(this.secrets, persistent ? join(this.config.dataDir, "mcp-servers.json") : undefined, mcpFetch.fetch, this.mcpOAuth, this.logger);
    this.automationStore = new AutomationStore({
      dataDir: this.config.dataDir,
      logger: this.logger,
      clock: () => this.core.clock(),
      core: this.core,
    });
    this.hubClient = new HubClient({
      core: this.core,
      secrets: this.secrets,
      fetch: opts.fetch,
      logger: this.logger,
      desk: () => this.desk,
      onEvent: (event) => this.hubEventRouter.handleEvent(event),
      deviceName: () => this.config.podName,
      onSignedOut: (message) => {
        void this.leaveCompany(message, { publishSignedOut: true }).catch(() => undefined);
      },
      onDisconnected: async (reason) => {
        await this.leaveCompany(reason, { publishSignedOut: false });
      },
      onPeriodicSync: () => this.apps.sync.periodicSync(),
      cliKeys: () => {
        const cli = readStoredHubCliCredentials({ dataDir: this.config.dataDir });
        return [cli?.apiKey, cli?.adminKey, ...setupHubKeys({ ...env, HELM_DATA_DIR: this.config.dataDir })];
      },
      onNewKey: async (joined, before) => {
        const homeDir = env.HOME ?? env.USERPROFILE;
        if (!homeDir) return;
        const { dataDir } = this.config;
        const files = await renewHubKey(joined, before, {
          homeDir, dataDir, env: { ...env, HELM_DATA_DIR: dataDir }, fetch: opts.fetch,
          failed: (file, error) => this.logger.warn("the new Hub key was not written", { area: "hub", file, error: error.message }),
        });
        if (files.length) this.logger.info("put the new Hub key where the old one was", { area: "hub", files });
      },
      onConfigChanged: () => {
        notifyAntigravityHubChange();
      },
      onProviders: () => {
        notifyAntigravityHubChange();
        void this.checkHarnesses();
      },
    });
    this.automationRunner = new AutomationRunner({
      store: this.automationStore,
      core: this.core,
      mcp: this.mcpClients,
      podName: this.config.podName,
      logger: this.logger,
      hub: {
        userId: () => this.hubClient.identity?.userId,
        deviceId: () => this.hubClient.deviceId(),
        reportAutomationRun: (report) => void this.hubClient.reportAutomationRun(report),
      },
    });
    this.apps = new AppsService(this.core, {
      dataDir: this.config.dataDir,
      logger: this.logger,
      runtime: {
        mcp: this.mcpClients,
        mcpOAuth: this.mcpOAuth,
        automationStore: this.automationStore,
        dataDir: this.config.dataDir,
        clock: () => this.core.clock(),
        sites: () => this.webApps.listApps().map((app) => app.id),
        identity: { userId: () => this.hubClient.identity?.userId, deviceId: () => this.hubClient.deviceId() },
        reportIssueToHub: async (entry) => {
          const app = this.core.apps.get(entry.appId);
          const localDoc = this.core.apps.getDoc(entry.appId) ?? undefined;
          const appName = sanitizeOutboundAppText(app?.name ?? entry.appId, localDoc);
          const reporter = this.hubClient.identity?.name;
          const safeTitle = sanitizeOutboundAppText(entry.title, localDoc);
          const safeDetail = entry.detail ? sanitizeOutboundAppText(entry.detail, localDoc) : undefined;
          const detailParts = [
            `App: ${appName}`,
            ...(reporter ? [`Reported by: ${reporter}`] : []),
            ...(safeDetail ? [safeDetail] : []),
          ];
          const saved = await this.hubClient.createIssue({
            kind: "automation_bug",
            severity: "medium",
            title: safeTitle,
            description: detailParts.join("\n"),
            automationId: app?.origin?.hubAppId ?? entry.appId,
            attachments: entry.componentId || entry.sourceId
              ? [{
                  name: "app-context.json",
                  contentType: "application/json",
                  content: JSON.stringify({
                    appId: entry.appId,
                    ...(app?.origin?.hubAppId ? { hubAppId: app.origin.hubAppId, release: app.origin.release } : {}),
                    ...(entry.componentId ? { componentId: entry.componentId } : {}),
                    ...(entry.sourceId ? { sourceId: entry.sourceId } : {}),
                  }),
                }]
              : [],
          });
          if (!this.hubClient.isConfigured()) {
            return { issueId: saved.id, hubStatus: "no_hub" as const };
          }
          return {
            issueId: saved.id,
            hubStatus: saved.syncedToHub ? ("sent" as const) : ("waiting" as const),
          };
        },
      },
    });
    this.appLook = new AppLookService({
      apps: this.apps,
      mcpClients: this.mcpClients,
      dataDir: this.config.dataDir,
      webDir: this.config.webDir,
    });
    this.cli = new CliRunner(persistent ? join(this.config.dataDir, "clis.json") : undefined, !!cloudPodSection(env));
    this.android = new AndroidCommandQueue(() => this.core.clock());

    this.ardiaHub = new ArdiaHub({
      podId: this.core.podId,
      tokens: () => [this.config.chromeToken, this.config.ownerToken, ...(this.config.meshToken ? [this.config.meshToken] : [])],
      logger: this.logger,
      appUrl: (appId) => this.webApps.listApps().find((app) => app.id === appId)?.url,
    });
    this.appLink = new AppLink({ ownerToken: () => this.config.ownerToken, publish: (event) => this.hub.publish(event) });
    this.webApps = new WebAppsStore(this.core);
    const podBrowser = {
      profileDir: join(this.config.dataDir, "browser-profile"),
      headless: this.config.playwrightHeadless,
      webApps: this.webApps,
      idleMs: Number(env.HELM_PLAYWRIGHT_IDLE_MS) || undefined,
      env,
    };
    this.cdpBrowser = opts.cdpBrowser ?? new CdpBrowserPod({ ...podBrowser, enabled: this.config.enablePlaywright, transport: opts.cdpTransport });
    const blood = { url: env.HELM_PUBLIC_BROWSER_URL?.trim(), token: env.HELM_PUBLIC_BROWSER_TOKEN?.trim() };
    if (blood.url && blood.token) this.publicBrowser = new CdpBrowserPod({ ...podBrowser, blood: { url: blood.url, token: blood.token } });
    else if (blood.url) this.logger.warn("HELM_PUBLIC_BROWSER_URL is set without HELM_PUBLIC_BROWSER_TOKEN: public pages open in Chromium");
    this.browser = new BrowserRouter({
      podId: this.core.podId,
      hub: this.ardiaHub,
      cdpBrowser: this.cdpBrowser,
      publicBrowser: this.publicBrowser,
      peers: () => this.mesh,
      logger: this.logger,
    });
    this.meshPeers = MeshPeerStore.forDataDir(this.config.dataDir);
    this.pairingStore = new PairingStore({
      dataDir: this.config.dataDir,
      podId: this.core.podId,
      now: () => this.core.clock().getTime(),
      replicatedSettings: this.core.settings,
      currentOwnerTokenHash: () => hashPairingKey(this.config.ownerToken),
      ownerTokenPinned: this.config.ownerTokenPinned,
    });
    this.pairingRateLimiter = new PairingRateLimiter({
      now: () => this.core.clock().getTime(),
      ...opts.pairingRateLimit,
    });
    this.sharedPods = SharedPodConfigStore.forDataDir(this.config.dataDir);
    this.mesh = new SyncManager({
      core: this.core,
      selfUrl: () => this.advertisedUrl,
      podName: this.config.podName,
      version: HELMD_VERSION,
      meshToken: () => this.config.meshToken,
      peers: [
        ...this.config.peers.map((url) => ({ url, source: "config" as const })),
        ...this.meshPeers.peers().map((p) => ({ url: p.url, source: p.source, podId: p.podId, podName: p.podName })),
      ],
      onPeerLearned: (peer) => {
        try {
          this.meshPeers.upsert({ url: peer.url, source: "heartbeat", podId: peer.podId, podName: peer.podName });
        } catch (e) {
          this.logger.warn("could not persist learned mesh peer", { peer: peer.url, error: errorMessage(e) });
        }
        this.syncSharedPods();
      },
      isForgotten: (url, podId) => this.meshPeers.isForgotten(url, podId),
      tailscale: this.config.tailscale,
      port: this.config.port,
      intervalMs: this.config.syncIntervalMs,
      browserCapabilities: () => this.browser.localCapabilities(),
      harnesses: () => this.harnessAccess.list(),
      logger: this.logger,
      fetch: opts.fetch,
      sync: opts.meshSync,
      onProgress: (progress) => this.hub.publish({ type: "mesh.sync.progress", progress }),
      secrets: this.secrets,
    });

    const releases = new ReleaseClient(HELMD_VERSION, { fetch: opts.fetch, token: env.HELM_GITHUB_TOKEN || env.GITHUB_TOKEN });
    this.updates = new UpdateManager({
      pod: () => ({ podId: this.core.podId, podName: this.config.podName, baseUrl: this.advertisedUrl, daemonVersion: HELMD_VERSION }),
      peers: () => {
        const registry = this.core.listPods().pods;
        return this.mesh.peerStates().map((peer) => ({
          ...peer, version: registry.find((pod) => pod.id === peer.podId || pod.baseUrl === peer.baseUrl)?.version,
        }));
      },
      readPeer: (url, via) => {
        const query = via.length ? `?via=${encodeURIComponent(JSON.stringify(via))}` : "";
        return this.mesh.getFromPeer(url, `/api/mesh/update-status${query}`, 3500 + via.length * 1000);
      },
      sendPeer: async (url, input) => {
        const response = await this.mesh.postToPeer(url, "/api/mesh/update", input, 12_000 + (input.via?.length ?? 0) * 1000);
        if (!response.ok) throw new Error(`Peer update request failed (HTTP ${response.status}): ${(await response.text()).slice(0, 200)}`);
        return response.json();
      },
      releases, settings: this.core.settings, repo: env.HELM_UPDATE_REPO?.trim() || undefined,
      installer: new UpdateInstaller(releases, { env, restarting: () => { this.restarting = true; }, shutdown: () => this.stop(), ...opts.updateInstaller }),
      publish: (event) => this.hub.publish(event),
    });
    // Personal Automations replicated by peers land in pod-local stores (Apps replicate natively via SQLite tables).
    this.unsubs.push(this.core.oplog.subscribe((entry, origin) => {
      if (origin !== "remote") return;
      const key = settingKeyOfOp(entry);
      if (key?.startsWith(AUTOMATIONS_MESH_SETTING_PREFIX)) this.scheduleMeshReconcile("automations");
    }));
    this.unsubs.push(this.core.oplog.subscribe((entry, origin) => {
      if (origin !== "remote") return;
      const key = settingKeyOfOp(entry);
      if (!key) return;
      if (/^updates\.(autoUpdate|repo)$/.test(key)) {
        queueMicrotask(() => {
          if (this.server) this.updates.configChanged();
        });
      }
      if (entry.kind !== "delete" && key.startsWith(REPLICATED_REVOKED_PREFIX)) {
        const revokedDeviceId = key.slice(REPLICATED_REVOKED_PREFIX.length);
        if (revokedDeviceId) {
          if (this.pairingStore.isLocalUnrevokedLegacyDevice(revokedDeviceId)) {
            try {
              this.rotateOwnerTokenForLegacySignOut();
            } catch (e) {
              this.logger.warn("failed to rotate main key for replicated old-pairing sign-out", { error: errorMessage(e) });
            }
          } else {
            this.pairingStore.applyReplicatedRevocation(revokedDeviceId);
            this.closeDeviceConnections(revokedDeviceId);
          }
        }
      }
    }));

    // `desk` is made below. Nobody asks it before helmd starts.
    const desk = () => this.desk;
    this.triggerEvents = new TriggerEvents({ core: this.core, logger: this.logger, get desk() { return desk(); } });
    this.internalEvents = new InternalEvents({
      core: this.core, events: this.triggerEvents, logger: this.logger, leads: () => !this.desk.hubSetUp() || this.desk.leads("hub"),
    });
    seedConnector(this.core, "android");
    this.slack = new SlackConnector({
      core: this.core,
      secrets: this.secrets,
      leads: () => this.desk.leads(),
      socketMode: opts.config?.slack?.socketMode !== undefined || env.HELM_SLACK_SOCKET_MODE !== undefined
        ? this.config.slack.socketMode : undefined,
      events: this.triggerEvents,
      logger: this.logger,
      fetch: opts.fetch,
      botToken: this.config.slack.botToken,
      appToken: this.config.slack.appToken,
      ownerUserId: this.config.slack.ownerUserId,
      botUserId: this.config.slack.botUserId,
      apiBaseUrl: this.config.slack.apiBaseUrl,
      WebSocketImpl: opts.slackWebSocket,
    });
    this.slackSession = new SlackSessionStore(this.secrets, { botToken: () => this.slack.botToken(), clock: () => this.core.clock() });
    this.slackWorkspace = new SlackWorkspaceClient({
      session: this.slackSession,
      filesDir: slackFilesDir(this.config.dataDir),
      fetch: opts.fetch,
      onMessageSending: (channel, text) => this.slack.noteSending(channel, text),
      onMessagePosted: (msg) => this.slack.notePosted(msg),
      // A custom Slack API base (tests / proxies) also disables per-workspace browser endpoints.
      ...(this.config.slack.apiBaseUrl.replace(/\/$/, "") !== "https://slack.com/api" ? { apiBaseUrl: this.config.slack.apiBaseUrl } : {}),
    });
    this.githubPrWatcher = new GithubPrWatcher({
      core: this.core,
      secrets: this.secrets,
      env,
      fetch: opts.fetch,
      logger: this.logger,
      chats: this.triggerEvents,
      leads: () => this.desk.leads(),
      reviewerLogin: () => this.github.reviewerLogin,
      apiBaseUrl: opts.githubApiBaseUrl,
      readGhToken: opts.readGhToken,
    });
    this.github = new GithubConnector({
      core: this.core,
      events: this.triggerEvents,
      prs: this.githubPrWatcher,
      logger: this.logger,
      reviewerLogin: this.config.github.reviewerLogin,
    });
    this.hubEventRouter = new HubEventRouter({
      events: this.triggerEvents,
      github: this.github,
      slack: this.slack,
    });
    const hubSetUp = () => {
      const { enabled, url, syncData } = this.hubClient.getConfig();
      return enabled && !!url && syncData !== false;
    };
    this.desk = {
      hubSetUp,
      decides: () => this.continuity.decides(),
      leads: (among) => this.continuity.leads(among),
      sync: () => this.continuity.sync(),
    };
    const timing = runTiming(env, opts.runTiming);
    this.triggers = new Triggers({ core: this.core, desk: this.desk, logger: this.logger, lateMs: timing.lateMs });

    this.secretRequests = new SecretRequestManager(this.core, this.secrets, this.hub, this.logger);
    this.autoCorrector = new AutoCorrector({
      core: this.core,
      secrets: this.secrets,
      logger: this.logger,
      leads: () => this.desk.leads(),
      slackConnector: () => this.slack.configured.socketMode ? this.slack.connector : undefined,
      reloadSlack: () => this.slack.reload(true),
    });
    this.tools = new ToolRegistry(this.core);
    this.t3Code = new T3CodeIntegration({
      core: this.core, mcp: this.mcpClients, secrets: this.secrets, logger: this.logger,
      relayPeerFor: mcpFetch.relayPeerFor, fetchImpl: mcpFetch.fetch,
    });
    this.t3McpWatcher = new T3McpWatcher({ core: this.core, mcp: this.mcpClients, logger: this.logger, publish: (event) => this.hub.publish(event) });
    this.dictation = new DictationService({
      core: this.core,
      secrets: this.secrets,
      dataDir: this.config.dataDir,
      env,
      fetch: opts.fetch,
      logger: this.logger,
      getHubProxyOverride: (provider) => this.hubClient.getDictationProxyOverride(provider),
      isHubKey: (value) => this.hubClient.isHubKey(value),
    });
    registerDictationTools(this.tools, this.dictation);
    this.clips = new ClipsService({
      dataDir: this.config.dataDir,
      dictation: this.dictation,
      logger: this.logger,
      hub: this.hubClient,
    });
    registerClipsTools(this.tools, this.clips);
    this.attachments = new AttachmentStore(persistent ? join(this.config.dataDir, "attachments") : join(tmpdir(), `helm-attachments-${crypto.randomUUID()}`));
    // Zero-config Cloud Pod bootstrap (HELM_HUB_URL + HELM_HUB_API_KEY) or prior `helm hub login` (`<dataDir>/hub-cli.json`).
    if (!this.hubClient.bootstrapFromEnv(env) && persistent) {
      if (this.hubClient.bootstrapFromCliCredentials(this.config.dataDir, this.secrets)) this.cliLoginAgreed = readStoredHubCliCredentials({ dataDir: this.config.dataDir })?.agreed ?? [];
    }
    this.hubSync = new HubSyncRelay({
      core: this.core,
      secrets: this.secrets,
      hubClient: this.hubClient,
      dataDir: this.config.dataDir,
      attachmentsDir: this.attachments.dir,
      podName: this.config.podName,
      env,
      fetch: opts.fetch,
      logger: this.logger,
      onOpsApplied: () => this.reconcileMesh(),
      onProgress: (progress) => this.hub.publish({ type: "mesh.sync.progress", progress }),
      mesh: {
        getSelfInfo: () => {
          const advertised = this.advertisedUrl;
          const allowLoopback = !!this.opts.allowLoopbackHubMesh;
          const rawOs = platform();
          const os = rawOs === "darwin" ? "macos" : rawOs === "win32" ? "windows" : "linux";
          const alwaysOn = env.HELM_CLOUD_POD === "1";
          return {
            podName: this.config.podName,
            advertiseUrl: !allowLoopback && isLoopbackUrl(advertised) ? "" : advertised,
            ...(this.tailscaleIp ? { tailscaleIp: this.tailscaleIp } : {}),
            os,
            arch: arch() === "arm64" ? "arm64" : "x64",
            version: HELMD_VERSION,
            browsers: this.browser.localCapabilities(),
            ...(this.harnessesChecked || !this.opts.probeHarnesses ? { harnesses: this.harnessAccess.list() } : {}),
            ...(alwaysOn ? { alwaysOn: true } : {}),
            currentMeshToken: this.config.meshToken,
            computerProof: computerProof(this.core.podId, this.config.chromeToken),
          };
        },
        applyDirectory: (directory) => this.applyHubMeshDirectory(directory),
      },
    });
    registerDebugTools(this.tools, this);
    registerCoreTools(this.tools, {
      core: this.core,
      secretRequests: this.secretRequests,
      browser: this.browser,
      cdpBrowser: this.cdpBrowser,
      publicBrowser: this.publicBrowser,
      webApps: this.webApps,
      ardiaHub: this.ardiaHub,
      mcp: this.mcpClients,
      cli: this.cli,
      attachments: this.attachments,
      android: this.android,
      slack: () => (this.slack.configured.canPost ? this.slack : undefined),
      slackWorkspace: this.slackWorkspace,
      t3McpWatcher: this.t3McpWatcher,
      t3Code: this.t3Code,
    });
    registerSelfConfigTools(this.tools, {
      core: this.core,
      secretRequests: this.secretRequests,
      mcpClients: this.mcpClients,
      discoverAcp: (refresh) => this.discoverAcp(refresh),
      diagnostics: () => this.diagnostics(),
    });
    registerWaitTool(this.tools, () => this.continuity);
    registerTriggerTools(this.tools, { core: this.core, triggers: this.triggers, secretRequests: this.secretRequests });
    registerAutomationAndHubTools(this.tools, {
      core: this.core,
      store: this.automationStore,
      runner: this.automationRunner,
      hub: this.hubClient,
      mcpClients: this.mcpClients,
      mcpOAuthStatus: (serverId) => this.mcpOAuth.status(serverId),
      secretRequests: this.secretRequests,
    });
    registerChatUiTools(this.tools, {
      core: this.core,
      attachments: this.attachments,
      apps: this.apps,
      mcpClients: this.mcpClients,
    });
    registerAppTools(this.tools, {
      core: this.core,
      apps: this.apps,
      look: this.appLook,
      secretRequests: this.secretRequests,
      attachments: this.attachments,
      mcpClients: this.mcpClients,
      mcpOAuthStatus: (serverId) => this.mcpOAuth.status(serverId),
    });
    const computers = new Computers({
      core: this.core,
      canRun: (config) => harnessRuns(config, {
        env,
        llm: this.llm,
        refused: (preset) => this.harnessAccess.isRefused(preset),
        viaHub: (preset) => this.hubClient.isConnected && this.hubClient.agentMode() !== "never" && hubSupportsHarness(preset),
        ...(this.harnessesChecked && { harnesses: this.harnessAccess.list() }),
      }),
      canStandIn: (config) => {
        if (config.provider !== "acp") return this.llm.canServe(config, { allowMock: false });
        if (!this.harnessesChecked) return false;
        return harnessRuns(config, {
          env,
          llm: this.llm,
          refused: (preset) => this.harnessAccess.isRefused(preset),
          harnesses: this.harnessAccess.list(),
        });
      },
      canPublish: (config) => harnessRuns(config, {
        env,
        llm: this.llm,
        refused: (preset) => this.harnessAccess.isRefused(preset),
        ...(this.opts.probeHarnesses && { harnesses: this.harnessAccess.list() }),
      }),
      knownModels: (preset) => this.acpModels.cachedModels(preset),
      cloudFolder: () => {
        const cloud = this.hubSync.getStatus();
        return cloud.enabled && cloud.configured ? cloud.folderPath : undefined;
      },
      configuredCloudFolder: () => env.HELM_CLOUD_WORKSPACE_DIR?.trim() || this.hubClient.getConfig().cloudFolderPath?.trim() || undefined,
      knownPod: (podId) => this.isKnownPod(podId),
      alwaysOn: env.HELM_CLOUD_POD === "1",
    });
    this.computers = computers;
    this.runtime = new AgentRuntime({
      continuity: () => this.continuity,
      roleHere: (role) => computers.roleHere(role),
      resolveStandIn: (role, thread, tried) => {
        if (
          role.modelConfig.provider !== "acp"
          && !thread?.pinnedPodId
          && !this.continuity.hasOtherComputers()
          && this.hubClient.isConnected
          && this.hubClient.agentMode() !== "never"
        ) return undefined;
        const standIn = computers.resolveStandIn(this.core.podId, role, tried);
        return standIn ? { role: computers.roleWithStandIn(role, standIn), standIn } : undefined;
      },
      podName: this.config.podName,
      core: this.core,
      hub: this.hub,
      llm: this.llm,
      tools: this.tools,
      logger: this.logger,
      maxTurns: this.config.maxAgentTurns,
      resolveAttachment: (attachment) => this.attachments.resolve(attachment),
      cloudWorkspace: {
        prepareForTurn: async () => (this.continuity.hubSilent ? undefined : this.hubSync.prepareForAgentTurn()),
        flushAfterTurn: () => this.hubSync.flushAfterAgentTurn(),
        fetchAttachments: (messages) => this.hubSync.fetchAttachments(messages),
        promptSection: () => this.hubSync.promptSection(),
        turnNotice: () => this.hubSync.turnNotice(),
      },
      promptAugment: (role, thread) => this.t3Code.promptSection(role, thread),
      clis: () => ({ missing: this.cli.missingKnown() }),
      computer: () => cloudPodSection(env),
      hubConnected: () => this.hubClient.isConnected,
      connectorSummary: () => {
        const slack = this.slack.configured;
        const slackState = slack.socketMode ? `${this.slack.connectionStatus}${slack.canPost ? "" : ", no bot token"}`
          : slack.canPost ? "configured" : "not configured";
        const owner = this.slack.ownerUserId;
        return [
          `Connectors: slack (${slackState}), github (${this.github.configured ? "configured" : "not configured"}). Check helm_connector_list only if this looks stale.`,
          owner && `On Slack the owner is <@${owner}> and you are @helm. Any other <@U…> mention is addressed to someone else.`,
        ].filter(Boolean).join("\n");
      },
      mcpInventory: (role) => {
        const inventory = mcpServerInventory(this.mcpClients.list(), (serverId) => this.mcpOAuth.status(serverId), role, (serverId) => this.mcpClients.cachedTools(serverId)?.map((x) => x.name));
        // Discover tools for usable servers in the background so the next prompt can name them.
        for (const s of inventory) if (s.access !== "not_allowed" && s.auth !== "sign-in required" && !s.tools) this.mcpClients.warmTools(s.id);
        return inventory;
      },
      acp: (() => {
        const daemon = this;
        return {
          mcpUrl: () => `${daemon.url}/mcp`,
          get ownerToken() { return daemon.config.ownerToken; },
          clientVersion: HELMD_VERSION,
          env,
          access: daemon.harnessAccess,
        };
      })(),
    });
    const self = this;
    this.apps.sync.attach({
      core: this.core,
      hub: {
        getActiveConnection: () => self.hubClient.getActiveConnection(),
        get identity() { return self.hubClient.identity; },
        deviceId: () => self.hubClient.deviceId(),
        onAuthRefused: (message) => {
          void self.leaveCompany(message, { publishSignedOut: true }).catch(() => undefined);
        },
      },
      fetch: opts.fetch,
      mcp: this.mcpClients,
      mcpOAuth: this.mcpOAuth,
      webApps: this.webApps,
      dictation: this.dictation,
      triggers: this.triggers,
      secrets: this.secrets,
      hubConfig: this.hubClient,
      automations: {
        has: (id) => !!this.automationStore.get(id),
        get: (id) => this.automationStore.get(id),
      },
      runtime: () => this.runtime,
      ...(this.opts.which ? { which: this.opts.which } : {}),
      dataDir: this.config.dataDir,
      purgeAppCache: () => this.apps.runtime.purgeCache(),
      captureScreenshots: async (appId, shareDoc) => {
        try {
          const preview = await Promise.race([
            self.appLook.sharePreview({ appId, doc: shareDoc, theme: "light" }),
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 8_000)),
          ]);
          return preview?.dataUri ? [preview.dataUri] : [];
        } catch {
          return [];
        }
      },
      onNotice: (message) => this.hub.publish({ type: "hub.notice", message, place: "hub" }),
      logger: this.logger,
    });
    this.continuity = new RunContinuity({
      core: this.core,
      hub: this.hub,
      logger: this.logger,
      podName: this.config.podName,
      store: new CheckpointStore(persistent ? join(this.config.dataDir, "runs") : undefined),
      runtime: () => this.runtime,
      computers,
      runHub: () => this.runHub(),
      hubSetUp,
      onLeads: () => {
        this.reloadConnectors();
        this.internalEvents.checkPeers();
      },
      toolProcesses: () => this.cli.processes(),
      files: {
        unsent: (opts) => this.hubSync.unsentFiles(opts),
        sync: async () => (this.hubSync.active ? this.hubSync.syncNow() : undefined),
        has: (file) => this.hubSync.hasFile(file),
      },
      network: () => Object.values(networkInterfaces()).flatMap((list) => list ?? []).filter((a) => !a.internal && !a.address.startsWith("fe80:")).map((a) => a.address).sort().join(),
      dropRequests: () => this.hubSync.dropRequests(),
      forms: this.secretRequests,
      harnessesReady: () => !this.opts.probeHarnesses || this.harnessesChecked,
      ensureHarnessesReady: async () => {
        if (!this.opts.probeHarnesses || this.harnessesChecked) return this.harnessesChecked;
        await this.checkHarnesses();
        return this.harnessesChecked;
      },
      onHarnessUnavailable: async (harness) => {
        this.harnessAccess.markRefused(harness);
        if (this.opts.probeHarnesses) await this.checkHarnesses();
        this.computers.publish();
      },
      hubAccess: () => ({ connected: this.hubClient.isConnected, mode: this.hubClient.agentMode() }),
      timing,
    });
    this.cli.held = (runId) => this.continuity.holds(runId);
    this.secretRequests.onNews = () => this.continuity.news();
    this.memoryWriter = new MemoryWriter({
      core: this.core,
      complete: (input) => this.runtime.complete(input),
      logger: this.logger,
      resolveSlackUsers: (ids) => this.slackWorkspace.lookupUserNames(ids),
      settleMs: opts.memoryWriterSettleMs,
    });
    this.memoryWriter.start();
    this.chatTitler = new ChatTitler({ core: this.core, complete: (input) => this.runtime.complete(input), logger: this.logger });

    this.unsubs.push(this.hub.subscribe((frame) => {
      if (frame.event.type === "run.finished" || frame.event.type === "run.updated") this.pruneRetiredMcpGraces();
    }));
    this.unsubs.push(this.core.onConnectorChange(() => this.reloadConnectors()));
    this.rpcHandlers = this.withChatTitles(createRpcHandlers(this.core));
    this.mcpServer = new McpServer(this.core, this.tools, (threadId) => this.runtime.acp?.toolContextFor(threadId));
    if (this.pairingStore.hasPendingLegacyRotation()) {
      try {
        this.rotateOwnerTokenForLegacySignOut();
      } catch (e) {
        this.logger.warn("failed to complete pending main-key rotation on startup", { error: errorMessage(e) });
      }
    }
    this.app = this.buildApp();
  }

  /** Single offboarding / leave-company cleanup used by sign-out, account disable, and disconnect. */
  private async leaveCompany(reason?: string, opts: { publishSignedOut?: boolean } = {}): Promise<void> {
    this.antigravityProxy.revokeAll();
    this.apps?.runtime.purgeCache();
    try {
      await this.apps?.sync.onLeaveCompany(reason);
    } finally {
      void this.hubClient.refreshLlm(0).then(() => this.checkHarnesses()).catch(() => undefined);
      if (opts.publishSignedOut) {
        this.hub.publish({ type: "hub.signed_out", message: reason ?? "Signed out of your company Hub." });
      }
    }
  }

  /** Re-check which local and Hub-backed harnesses this pod can offer right now. */
  refreshHarnesses(): Promise<void> {
    return this.checkHarnesses();
  }

  /** `threads.send` that also asks the Chat Titler to name a new chat after its first (waking) owner message. */
  private withChatTitles(handlers: RpcHandlers<RpcContext>): RpcHandlers<RpcContext> {
    const send = handlers["threads.send"];
    handlers["threads.send"] = async (p, ctx) => {
      const res = await send(p, ctx);
      if (p.wake !== false && res.message.authorType === "owner") this.chatTitler.maybeSummarize(p.threadId, p.content);
      return res;
    };
    handlers["threads.setPod"] = async (p) => ({ thread: this.triggers.setThreadPod(p.threadId, p.podId, p.only) });
    const listPods = handlers["mesh.pods.list"];
    handlers["mesh.pods.list"] = async (p, ctx) => {
      const res = await listPods(p, ctx);
      const podNames: Record<string, string> = { ...(res.podNames ?? {}) };
      for (const [podId, peer] of this.hubMeshPeers) {
        if (peer.podName && !podNames[podId]) podNames[podId] = peer.podName;
      }
      const facts = this.computerFacts(res.pods);
      for (const [podId, item] of Object.entries(facts)) {
        if (item.podName && !podNames[podId]) podNames[podId] = item.podName;
      }
      return { ...res, podNames, computerFacts: facts };
    };
    return handlers;
  }

  /** Publish this computer's non-secret facts (version, browsers, harnesses, OS/arch) to replicated settings. */
  publishSelfFacts(): void {
    const rawOs = platform();
    const os = rawOs === "darwin" ? "macos" : rawOs === "win32" ? "windows" : "linux";
    const alwaysOn = this.env.HELM_CLOUD_POD === "1";
    const existing = ComputerFacts.safeParse(this.core.settings.get(`${POD_FACTS_SETTING_PREFIX}${this.core.podId}`, undefined)).data;
    const harnesses = this.harnessesChecked || !this.opts.probeHarnesses ? this.harnessAccess.list() : existing?.harnesses;
    const next: ComputerFacts = {
      podId: this.core.podId,
      podName: this.config.podName,
      version: HELMD_VERSION,
      os,
      arch: arch() === "arm64" ? "arm64" : "x64",
      browsers: this.browser.localCapabilities(),
      ...(harnesses !== undefined ? { harnesses } : {}),
      ...(alwaysOn ? { alwaysOn: true as const } : {}),
    };
    const comparable = (item: ComputerFacts | undefined) => {
      if (!item) return null;
      const { updatedAt: _u, lastSeenAt: _l, ...rest } = item;
      return rest;
    };
    if (JSON.stringify(comparable(existing)) !== JSON.stringify(comparable(next))) {
      this.core.settings.set(`${POD_FACTS_SETTING_PREFIX}${this.core.podId}`, {
        ...next,
        updatedAt: this.core.clock().toISOString(),
      });
    }
  }

  /** True when `podId` is this pod, a registered mesh peer, a Hub-announced peer, or a pod seen on Hub continuity. */
  private isKnownPod(podId: string): boolean {
    if (podId === this.core.podId) return true;
    if (this.hubMeshPeers.has(podId)) return true;
    if (this.core.mesh.listPods().pods.some((p) => p.id === podId)) return true;
    return this.continuity?.knowsPod(podId) === true;
  }

  /**
   * Resolve facts for every known computer (local pod, direct mesh pods, and Hub-known computers such as
   * the always-on container). Replicated `run_pod.<id>` and `mesh.podFacts.<id>` rows are believed ONLY
   * when authored by `<id>` itself and `<id>` is a known computer.
   * Unknown fields stay `undefined` so no surface ever shows an unknown as "none".
   */
  computerFacts(knownPods: readonly PodNode[] = this.core.listPods().pods): Record<string, ComputerFacts> {
    const podById = new Map(knownPods.map((pod) => [pod.id, pod]));
    const replicatedFacts = this.core.settings.list(POD_FACTS_SETTING_PREFIX);
    const replicatedRunPods = this.core.settings.list(RUN_POD_SETTING_PREFIX);

    const ids = new Set<string>([this.core.podId]);
    for (const pod of knownPods) ids.add(pod.id);
    for (const peer of this.mesh.peerStates()) if (peer.podId) ids.add(peer.podId);
    for (const podId of this.hubMeshPeers.keys()) ids.add(podId);
    for (const c of this.core.listPods().computers) ids.add(c.podId);

    const out: Record<string, ComputerFacts> = {};
    for (const podId of ids) {
      if (!podId) continue;
      const factsKey = `${POD_FACTS_SETTING_PREFIX}${podId}`;
      const runPodKey = `${RUN_POD_SETTING_PREFIX}${podId}`;
      const parsedFacts = this.core.settings.authorOf(factsKey) === podId
        ? ComputerFacts.safeParse(replicatedFacts[factsKey]).data
        : undefined;
      const runPod = this.core.settings.authorOf(runPodKey) === podId
        ? replicatedRunPods[runPodKey]
        : undefined;
      const hubPeer = this.hubMeshPeers.get(podId);
      out[podId] = resolveComputerFacts({
        podId,
        pod: podById.get(podId as PodId),
        facts: parsedFacts,
        runPod,
        hubPeer,
      });
    }
    return out;
  }

  /** The Hub that decides which computer works on a turn, while data syncs with it. */
  private runHub(): RunHub | undefined {
    const conn = this.hubSync.active ? this.hubClient.getActiveConnection() : undefined;
    if (!conn) return undefined;
    const paths = { beat: HUB_RUN_BEAT_PATH, claim: HUB_RUN_CLAIM_PATH };
    return {
      id: Bun.hash(`${conn.url} ${conn.apiKey}`).toString(36),
      post: async (what, body, timeoutMs) => {
        const res = await (this.opts.fetch ?? fetch)(`${conn.url}${paths[what]}`, {
          method: "POST", signal: AbortSignal.timeout(timeoutMs), body: JSON.stringify(body),
          headers: { "content-type": "application/json", authorization: `Bearer ${conn.apiKey}` },
        });
        if (!res.ok) throw Object.assign(new Error(`HTTP ${res.status}`), { status: res.status });
        return res.json();
      },
      sync: () => this.hubSync.syncOps(),
    };
  }

  /** Base URL this pod is reachable at (advertised to peers). */
  get url(): string {
    if (this.config.advertiseUrl) return this.config.advertiseUrl.replace(/\/$/, "");
    return httpUrl(localConnectHost(this.config.host), this.port);
  }

  get port(): number {
    return this.server?.port ?? this.config.port;
  }

  /** Every address helmd is listening on right now. */
  get listeners(): DaemonListener[] {
    return this.servers.map(({ server, host, kind }) => {
      const port = server.port ?? this.port;
      return { host, port, url: httpUrl(host, port), kind };
    });
  }

  /** e.g. `http://127.0.0.1:4242 and http://100.75.158.99:4242 (tailnet)`. */
  get listenSummary(): string {
    const parts = this.listeners.map((l) =>
      l.kind === "tailnet" ? `${l.url} (tailnet)` : l.host === "0.0.0.0" || l.host === "::" ? `${l.url} (all interfaces)` : l.url,
    );
    return parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "(not listening)");
  }

  /** URL other pods should use for this pod: explicit advertise URL, else detected Tailscale URL, else the local URL. */
  get advertisedUrl(): string {
    return this.config.advertiseUrl?.replace(/\/$/, "") ?? this.detectedAdvertiseUrl ?? this.url;
  }

  /**
   * Detect this machine's Tailscale IPv4. In `auto` mode, also listen on it
   * (same port, same handlers) so tailnet pods and phones reach this pod
   * without exposing it on LAN / public Wi-Fi. With an explicit `HELM_HOST`,
   * only advertise it when that host already covers the Tailscale interface.
   */
  private async setupTailscale(): Promise<void> {
    if (!this.config.tailscale) return;
    const auto = isAutoHost(this.config.host);
    if (!auto && this.config.advertiseUrl) return;
    const ip = await this.detectTailscale();
    if (!ip) return;
    this.tailscaleIp = ip;
    if (auto) {
      this.bindTailnet(ip);
      return;
    }
    const host = this.config.host;
    if (host !== "0.0.0.0" && host !== "::" && host !== ip) return;
    if (this.config.advertiseUrl) return;
    this.detectedAdvertiseUrl = httpUrl(ip, this.port);
    this.logger.info("advertising Tailscale URL", { url: this.detectedAdvertiseUrl });
  }

  private async detectTailscale(): Promise<string | undefined> {
    try {
      return await (this.opts.detectTailscaleIp ?? detectTailscaleIpv4)();
    } catch (e) {
      this.logger.warn("Tailscale detection failed", { error: errorMessage(e) });
      return undefined;
    }
  }

  /** The current tailnet listener (`auto` mode), if bound. */
  private get tailnetListener() {
    return this.servers.find((s) => s.kind === "tailnet");
  }

  /**
   * Listen on `<ip>:<port>` with the shared handlers and advertise it. Returns
   * false (recording why) when the address can't be bound, e.g. EADDRINUSE.
   */
  private bindTailnet(ip: string): boolean {
    const tailnetUrl = httpUrl(ip, this.port);
    try {
      this.servers.push({ server: this.listen(ip, this.port), host: ip, kind: "tailnet" });
    } catch (e) {
      this.tailnetBindError = errorMessage(e);
      this.logger.warn("could not listen on the Tailscale address; serving loopback only", { url: tailnetUrl, error: this.tailnetBindError });
      return false;
    }
    this.tailnetBindError = undefined;
    if (!this.config.advertiseUrl) {
      this.detectedAdvertiseUrl = tailnetUrl;
      this.logger.info("advertising Tailscale URL", { url: tailnetUrl });
    }
    return true;
  }

  /**
   * `auto` mode: keep watching for the Tailscale address so a helmd that booted
   * before `tailscale0` came up (or whose tailnet IP changed) starts serving
   * the tailnet without a restart. Polls fast for the first minutes, then slow.
   */
  private startTailscaleWatch(): void {
    const tuning = this.opts.tailscaleWatch;
    if (tuning === false || !this.config.tailscale || !isAutoHost(this.config.host)) return;
    const fastMs = tuning?.fastMs ?? 5_000;
    const slowMs = tuning?.slowMs ?? 30_000;
    const fastUntil = Date.now() + (tuning?.fastWindowMs ?? 2 * 60_000);
    const schedule = () => {
      if (!this.server) return;
      this.tailscaleWatchTimer = setTimeout(() => {
        void this.refreshTailscaleListener().finally(schedule);
      }, Date.now() < fastUntil ? fastMs : slowMs);
      this.tailscaleWatchTimer.unref?.();
    };
    schedule();
  }

  /**
   * One watcher tick: when the detected Tailscale IP isn't bound yet, bind it
   * (dropping a listener on a stale tailnet IP) and re-advertise this pod.
   * Returns true when a new listener was bound.
   */
  async refreshTailscaleListener(): Promise<boolean> {
    if (!this.server || this.tailscaleChecking) return false;
    this.tailscaleChecking = true;
    try {
      const ip = await this.detectTailscale();
      if (!ip || !this.server) return false;
      const current = this.tailnetListener;
      if (current?.host === ip) return false;
      this.tailscaleIp = ip;
      if (current) {
        this.servers.splice(this.servers.indexOf(current), 1);
        current.server.stop(true);
        this.logger.info("closed listener on stale Tailscale address", { url: httpUrl(current.host, this.port) });
      }
      if (!this.bindTailnet(ip)) return false;
      this.logger.info("bound late-arriving Tailscale listener", {
        area: "app", url: httpUrl(ip, this.port), urls: this.listeners.map((l) => l.url), advertiseUrl: this.advertisedUrl,
      });
      try {
        this.mesh.registerSelf();
      } catch (e) {
        this.logger.warn("could not re-register this pod after binding Tailscale", { error: errorMessage(e) });
      }
      this.syncSharedPods();
      void this.hubSync.announceMesh().catch(() => undefined);
      return true;
    } finally {
      this.tailscaleChecking = false;
    }
  }

  /**
   * Apply the peer directory returned by Helm Hub (`POST /api/mesh/announce`):
   * adopt the user's canonical mesh token and automatically wire up every reachable peer pod
   * signed into the same Helm Hub account (respecting explicitly removed/forgotten peers).
   */
  private applyHubMeshDirectory(directory: {
    meshToken: string;
    peers: readonly HubMeshPeer[];
  }): void {
    // Remember every computer announced on this Hub account, including Hub-only containers with no direct `advertiseUrl`.
    this.hubMeshPeers.clear();
    for (const peer of directory.peers) {
      if (peer.podId) this.hubMeshPeers.set(peer.podId, peer);
    }
    const allowLoopback = !!this.opts.allowLoopbackHubMesh;
    let tokenChanged = false;
    if (
      !this.config.meshTokenPinned &&
      directory.meshToken &&
      directory.meshToken.length >= 8 &&
      directory.meshToken !== this.config.meshToken
    ) {
      this.config.meshToken = directory.meshToken;
      storeMeshToken(this.config.dataDir, directory.meshToken, {
        ownerToken: this.config.ownerToken,
        chromeToken: this.config.chromeToken,
      });
      tokenChanged = true;
      this.logger.info("adopted canonical mesh token from Helm Hub account");
    }
    this.dropSignedOutPeers(directory.peers, tokenChanged);

    const toSync: string[] = [];
    let changed = tokenChanged;
    for (const peer of directory.peers) {
      if (peer.podId === this.core.podId) continue;
      if (!peer.advertiseUrl) continue;
      let url: string;
      try {
        url = normalizePodUrl(peer.advertiseUrl);
      } catch {
        continue;
      }
      if (!allowLoopback && isLoopbackUrl(url)) continue;
      if (url === this.advertisedUrl || url === this.url) continue;
      if (this.meshPeers.isForgotten(url, peer.podId)) continue;

      // If this pod's Hub-advertised URL changed (e.g. Tailscale IP rotated), drop stale Hub URLs cleanly.
      const stale = this.meshPeers.pruneStaleHubPeerUrls(peer.podId, url);
      for (const oldUrl of stale) this.mesh.removePeer(oldUrl);
      for (const existing of this.mesh.peerStates()) {
        if (existing.source === "hub" && existing.podId === peer.podId && existing.baseUrl !== url) {
          this.mesh.removePeer(existing.baseUrl);
        }
      }

      const had = this.mesh.hasPeer(url);
      if (!this.mesh.addPeer(url, "hub")) continue;
      this.meshPeers.upsert({
        url,
        source: "hub",
        podId: peer.podId,
        ...(peer.podName ? { podName: peer.podName } : {}),
      });
      if (!had || tokenChanged) {
        toSync.push(url);
        changed = true;
      }
    }

    if (changed) this.syncSharedPods();
    for (const url of toSync) {
      const run = this.mesh.startPeerSync(url);
      run.done.catch((e) => this.logger.debug("hub auto-mesh peer sync deferred", { peer: url, error: errorMessage(e) }));
    }
  }

  /**
   * Forgets computers the account does not list any more, before anything is sent to them: every request to a peer
   * carries the mesh token, and a computer that was signed out must not get the new one. `HELM_PEERS` stay.
   */
  private dropSignedOutPeers(listed: readonly { podId: string; advertiseUrl: string }[], tokenChanged: boolean): void {
    const ids = new Set(listed.map((p) => p.podId)), urls = new Set(listed.map((p) => p.advertiseUrl.replace(/\/$/, "")));
    const isListed = (podId: string | undefined, url: string) => (podId !== undefined && ids.has(podId)) || urls.has(url.replace(/\/$/, ""));
    const states = this.mesh.peerStates();
    const configured = new Set(states.filter((p) => p.source === "config").map((p) => p.baseUrl));
    const gone = states.filter((p) => (p.source === "hub" || (tokenChanged && p.source !== "config")) && !isListed(p.podId, p.baseUrl));
    const goneIds = new Set(gone.map((p) => p.podId));
    // Also those this computer only heard of from another one.
    const pods = this.core.listPods().pods.filter((p) => p.id !== this.core.podId && (goneIds.has(p.id) || (tokenChanged && !isListed(p.id, p.baseUrl) && !configured.has(p.baseUrl.replace(/\/$/, "")))));
    if (!gone.length && !pods.length) return;
    for (const p of gone) this.mesh.removePeer(p.baseUrl);
    for (const p of pods) this.core.unregisterPod(p.id);
    this.meshPeers.drop(new Set(gone.map((p) => p.baseUrl)));
    this.logger.info("dropped mesh peers that are not in the Helm Hub account any more", { peers: gone.map((p) => p.baseUrl) });
    this.syncSharedPods([...gone.map((p) => ({ url: p.baseUrl })), ...pods.map((p) => ({ podId: p.id }))]);
  }

  /* ================================ mesh pairing ============================ */

  /**
   * Refresh `<dataDir>/pods.json` with this pod (loopback + advertised URL),
   * every peer and known mesh pod, and the current mesh token. The
   * hidden page of Desktop on this machine reads the pods' names and tokens there.
   */
  syncSharedPods(remove?: { url?: string; podId?: string }[]): void {
    try {
      const loopback = httpUrl(localConnectHost(this.config.host), this.port);
      const advertised = this.advertisedUrl;
      const pods = new Map<string, { podId?: string; name?: string; baseUrl: string; lastSeenAt?: string }>();
      for (const p of this.core.listPods().pods) {
        if (p.id !== this.core.podId) pods.set(p.baseUrl.replace(/\/$/, ""), { podId: p.id, name: p.name, baseUrl: p.baseUrl, lastSeenAt: p.lastHeartbeatAt });
      }
      for (const p of this.mesh.peerStates()) {
        const known = pods.get(p.baseUrl);
        pods.set(p.baseUrl, {
          baseUrl: p.baseUrl,
          podId: p.podId ?? known?.podId,
          name: p.podName ?? known?.name,
          lastSeenAt: p.lastOkAt ?? known?.lastSeenAt,
        });
      }
      this.sharedPods.update({
        local: { podId: this.core.podId, name: this.config.podName, urls: advertised === loopback ? [loopback] : [loopback, advertised] },
        pods: [...pods.values()],
        remove,
        meshToken: this.config.meshToken,
      });
    } catch (e) {
      this.logger.warn("could not update the shared pod config", { file: this.sharedPods.file, error: errorMessage(e) });
    }
  }

  private unreachableHint(advertiseUrl: string, auto: boolean): string {
    const ts = this.tailscaleIp;
    if (auto && ts && this.tailnetBindError) {
      return `helmd could not listen on its Tailscale address http://${ts}:${this.port} (${this.tailnetBindError}), so it serves 127.0.0.1 only for now. helmd keeps retrying and binds it as soon as it can.`;
    }
    if (auto && !this.config.tailscale) return `HELM_TAILSCALE=0, so helmd listens on 127.0.0.1 only. Unset it (with Tailscale running) or set HELM_HOST and HELM_ADVERTISE_URL so other pods can reach this one.`;
    if (auto) return `No Tailscale address found, so helmd listens on 127.0.0.1 only. Start Tailscale; helmd binds the Tailscale address automatically once it appears.`;
    if (ts) return `HELM_HOST=${this.config.host} keeps helmd on that address only. Unset HELM_HOST so it also listens on Tailscale (http://${ts}:${this.port}).`;
    return `This pod advertises ${advertiseUrl}, which other machines cannot reach. Unset HELM_HOST and run Tailscale, or set HELM_ADVERTISE_URL to an address peers can reach.`;
  }

  /** `mesh.ticket.create`: create a one-time pairing ticket (valid 10 minutes, single use). */
  createPairingTicket(kind: PairTicketKind = "computer") {
    const advertiseUrl = this.advertisedUrl;
    const reachable = !isLoopbackUrl(advertiseUrl);
    const auto = isAutoHost(this.config.host);
    const warning = reachable ? undefined : this.unreachableHint(advertiseUrl, auto);
    const created = this.pairingStore.createTicket(kind, { ttlMs: this.opts.pairingTicketTtlMs });
    const payload = { url: advertiseUrl, ticket: created.ticket, podName: this.config.podName };
    return {
      ticketId: created.ticketId,
      kind,
      podId: this.core.podId,
      podName: this.config.podName,
      advertiseUrl,
      reachable,
      ...(warning ? { warning } : {}),
      code: encodePairCode(payload),
      uri: encodePhonePairUri(payload),
      expiresAt: created.expiresAt,
    };
  }

  /** `mesh.ticket.status`: check whether a one-time pairing ticket is pending, used, cancelled, or expired. */
  getPairingTicketStatus(ticketId: string) {
    const status = this.pairingStore.getTicketStatus(ticketId);
    if (!status) throw new HelmError("not_found", "Pairing ticket not found.");
    return status;
  }

  /** `mesh.ticket.cancel`: cancel an unused pairing ticket when the dialog closes. */
  cancelPairingTicket(ticketId: string) {
    return { ok: true as const, cancelled: this.pairingStore.cancelTicket(ticketId) };
  }

  /** `mesh.devices.list`: list paired phones and devices across this computer and other own computers. */
  listPairedDevices(): PairedDevice[] {
    const podNames = this.core.podNames();
    podNames[this.core.podId] = this.config.podName;
    for (const [podId, peer] of this.hubMeshPeers) {
      if (peer.podName && !podNames[podId]) podNames[podId] = peer.podName;
    }
    return this.pairingStore.listDevices().map((device) => {
      const podName = device.podName ?? (device.podId ? podNames[device.podId] : undefined);
      return podName ? { ...device, podName } : device;
    });
  }

  /** Close every open WebSocket and abort every active request belonging to a revoked device. */
  private closeDeviceConnections(id: string, excludeController?: AbortController): void {
    const sockets = this.deviceSockets.get(id);
    if (sockets) {
      this.deviceSockets.delete(id);
      for (const ws of sockets) {
        try { ws.close(4001, "Device removed"); } catch { /* closing */ }
      }
    }
    const controllers = this.deviceControllers.get(id);
    if (controllers) {
      for (const ac of [...controllers]) {
        if (ac === excludeController) continue;
        controllers.delete(ac);
        try { ac.abort(new Error("Device removed")); } catch { /* already aborted */ }
      }
      if (controllers.size === 0) this.deviceControllers.delete(id);
    }
  }

  /** Track an in-flight HTTP request belonging to a paired device or owner-token caller so revocation/rotation aborts it immediately. */
  private trackRequestSignal(
    opts: { deviceId?: string; ownerToken?: boolean },
    upstream?: AbortSignal,
  ): { signal: AbortSignal | undefined; controller?: AbortController; release: () => void } {
    if (!opts.deviceId && !opts.ownerToken) return { signal: upstream, release: () => {} };
    const ac = new AbortController();
    const onUpstream = () => ac.abort(upstream?.reason);
    if (upstream) {
      if (upstream.aborted) ac.abort(upstream.reason);
      else upstream.addEventListener("abort", onUpstream, { once: true });
    }
    if (opts.deviceId) {
      let set = this.deviceControllers.get(opts.deviceId);
      if (!set) {
        set = new Set();
        this.deviceControllers.set(opts.deviceId, set);
      }
      set.add(ac);
    }
    if (opts.ownerToken) {
      this.ownerTokenControllers.add(ac);
    }
    return {
      signal: ac.signal,
      controller: ac,
      release: () => {
        upstream?.removeEventListener("abort", onUpstream);
        if (opts.deviceId) {
          const cur = this.deviceControllers.get(opts.deviceId);
          cur?.delete(ac);
          if (cur && cur.size === 0) this.deviceControllers.delete(opts.deviceId);
        }
        if (opts.ownerToken) {
          this.ownerTokenControllers.delete(ac);
        }
      },
    };
  }

  /** Currently `running` turns on THIS pod that are actively executing inside a live local CLI process started by Helm. */
  private liveCliRunPids(): Map<string, number> {
    const live = new Map<string, number>();
    for (const proc of this.runtime.harnessProcesses()) {
      if (!(proc.pid > 0)) continue;
      for (const runId of proc.runIds) {
        const run = this.core.runs.get(runId);
        if (run && run.podId === this.core.podId && run.status === "running") {
          live.set(runId, proc.pid);
        }
      }
    }
    return live;
  }

  /** Drop expired graces and any pre-rotation turn whose local CLI process ended or left `running`. */
  private pruneRetiredMcpGraces(): void {
    const now = (this.opts.now ?? Date.now)();
    const live = this.liveCliRunPids();
    for (let i = this.retiredMcpGraces.length - 1; i >= 0; i--) {
      const grace = this.retiredMcpGraces[i]!;
      if (now >= grace.expiresAt) {
        this.retiredMcpGraces.splice(i, 1);
        continue;
      }
      for (const [threadId, runPids] of grace.runsByThread) {
        for (const [runId, pid] of [...runPids]) {
          if (live.get(runId) !== pid) {
            runPids.delete(runId);
          }
        }
        if (runPids.size === 0) grace.runsByThread.delete(threadId);
      }
      if (grace.runsByThread.size === 0) this.retiredMcpGraces.splice(i, 1);
    }
  }

  /**
   * Rotate this computer's main key (`ownerToken`) so every phone paired the old way is signed out immediately.
   *
   * Ordering is crash-safe: `<dataDir>/credentials.json` is written atomically and flushed FIRST.
   * - Crash before rename: old key remains intact on disk and keeps working on restart.
   * - Crash after rename: new key is intact on disk, and on restart `PairingStore` sees the hash change
   *   and clears every stale old-pairing row automatically.
   * Never leaves the computer with no working key.
   */
  rotateOwnerTokenForLegacySignOut(excludeController?: AbortController): { rotated: boolean; revokedIds: string[] } {
    if (this.config.ownerTokenPinned) throw new HelmError("conflict", "This computer's key is set from outside (HELM_TOKEN). Change it there.");
    if (!this.pairingStore.hasLocalUnrevokedLegacyDevice()) {
      return { rotated: false, revokedIds: [] };
    }
    const oldToken = this.config.ownerToken;
    const newToken = randomToken();
    storeOwnerToken(this.config.dataDir, newToken, {
      chromeToken: this.config.chromeToken,
      meshToken: this.config.meshToken,
    });

    const liveCliRuns = this.liveCliRunPids();
    if (liveCliRuns.size > 0) {
      const runsByThread = new Map<string, Map<string, number>>();
      for (const [runId, pid] of liveCliRuns) {
        const run = this.core.runs.get(runId);
        if (!run) continue;
        let map = runsByThread.get(run.threadId);
        if (!map) {
          map = new Map();
          runsByThread.set(run.threadId, map);
        }
        map.set(runId, pid);
      }
      if (runsByThread.size > 0) {
        const now = (this.opts.now ?? Date.now)();
        this.retiredMcpGraces.push({ oldToken, expiresAt: now + RETIRED_MCP_GRACE_MAX_MS, runsByThread });
      }
    }
    this.config.ownerToken = newToken;

    // Cut off every open WebSocket and in-flight HTTP request authenticated with the old ownerToken.
    for (const ws of [...this.ownerTokenSockets]) {
      this.ownerTokenSockets.delete(ws);
      try { ws.close(4001, "Main key rotated"); } catch { /* closing */ }
    }
    for (const ac of [...this.ownerTokenControllers]) {
      if (ac === excludeController) continue;
      this.ownerTokenControllers.delete(ac);
      try { ac.abort(new Error("Main key rotated")); } catch { /* already aborted */ }
    }
    // Close `/ws/desktop` so the Blood app immediately reconnects with the new credentials.json token and updates helm.json.
    this.appLink.disconnectForTokenRotation();
    // Close any `/ws/chrome-ext` session authenticated with the old ownerToken (leaving `chromeToken` sessions untouched).
    this.ardiaHub.disconnectByToken(oldToken);

    const revokedIds = this.pairingStore.revokeAllLocalLegacyDevices();
    if (this.hubSync.active) void this.hubSync.syncOps().catch(() => undefined);
    this.logger.info("rotated main key to sign out old full-access pairings", { revokedCount: revokedIds.length });
    return { rotated: true, revokedIds };
  }

  /** `mesh.devices.remove`: revoke a paired device's access token immediately and disconnect it (rotating the main key only when an unrevoked local legacy pairing exists in this computer's own pairing.sqlite, and forwarding to the owning computer when remote). */
  async removePairedDevice(
    id: string,
    excludeController?: AbortController,
  ): Promise<{ ok: true; removed: boolean; pending?: boolean; pendingPodId?: PodId; revokedIds?: string[]; devices: PairedDevice[] }> {
    if (this.pairingStore.isLocalUnrevokedLegacyDevice(id)) {
      const { revokedIds } = this.rotateOwnerTokenForLegacySignOut(excludeController);
      return {
        ok: true as const,
        removed: revokedIds.length > 0,
        revokedIds,
        devices: this.listPairedDevices(),
      };
    }
    const meta = this.pairingStore.getDeviceMeta(id);
    if (meta.legacyFullAccess && (!meta.podId || meta.podId === this.core.podId)) {
      // Already revoked local legacy pairing, or forged/stale replicated legacy row claiming this pod: harmless no-op.
      return {
        ok: true as const,
        removed: false,
        devices: this.listPairedDevices(),
      };
    }

    const res = this.pairingStore.removeDevice(id);
    this.closeDeviceConnections(id, excludeController);
    let pending = false;
    let pendingPodId: PodId | undefined;
    let revokedIds: string[] | undefined;

    if (!res.local && res.podId && res.podId !== this.core.podId) {
      if (res.legacyFullAccess) {
        this.pairingStore.markRemoteLegacyPending(res.podId);
      }
      const peerUrl =
        this.mesh.peerStates().find((p) => p.podId === res.podId)?.baseUrl ??
        this.core.listPods().pods.find((p) => p.id === res.podId)?.baseUrl ??
        this.hubMeshPeers.get(res.podId)?.advertiseUrl;
      let confirmed = false;
      if (peerUrl && this.config.meshToken) {
        try {
          const doFetch = this.opts.fetch ?? globalThis.fetch.bind(globalThis);
          const remote = await doFetch(`${peerUrl.replace(/\/$/, "")}/api/rpc`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${this.config.meshToken}`,
            },
            body: JSON.stringify({ id: `rm-dev-${Date.now()}`, method: "mesh.devices.remove", params: { id } }),
            signal: AbortSignal.timeout(4_000),
          });
          if (remote.ok) {
            const parsed = (await remote.json().catch(() => undefined)) as { ok?: boolean; result?: { revokedIds?: string[] } } | undefined;
            if (parsed?.ok) {
              this.pairingStore.ackRevocation(id, res.podId);
              if (Array.isArray(parsed.result?.revokedIds)) {
                revokedIds = parsed.result.revokedIds;
                for (const rid of revokedIds) this.pairingStore.ackRevocation(rid, res.podId);
              }
              confirmed = true;
            }
          }
        } catch {
          // Remote computer is offline or unreachable directly; replicated tombstone will apply when it is back.
        }
      }
      if (!confirmed) {
        pending = true;
        pendingPodId = res.podId;
      }
      if (this.hubSync.active) void this.hubSync.syncOps().catch(() => undefined);
    }

    return {
      ok: true as const,
      removed: res.removed,
      ...(pending ? { pending: true, pendingPodId } : {}),
      ...(revokedIds ? { revokedIds } : {}),
      devices: this.listPairedDevices(),
    };
  }

  /** `mesh.devices.rename`: update a paired device's name (and optional clientId/proof when called by the device itself). */
  renamePairedDevice(
    id: string,
    name: string,
    opts: { auto?: boolean; clientId?: string; clientProof?: string; isSelf?: boolean } = {},
  ) {
    const res = this.pairingStore.renameDevice(id, name, opts);
    if (res.conflict) throw new HelmError("conflict", res.conflict);
    return { ok: true as const, updated: res.updated, devices: this.listPairedDevices() };
  }

  /**
   * `mesh.add_peer`: pair with another pod without restarting. When given a
   * one-time pairing code (`helm-pair:...` or `helm://pair?...`), exchanges it
   * at `POST /api/pair/exchange` for mesh access first, then heartbeats and
   * starts the chunked backfill both ways; returns when the backfill finishes
   * or after `addPeerWaitMs` (then `syncing: true`, progress keeps streaming),
   * and only then persists the peer (mesh-peers.json) and token
   * (credentials.json). A failed handshake, or a backfill failing within the
   * wait, rolls the token and peer list back.
   */
  addMeshPeer(input: { pairCode?: string; url?: string; ticket?: string; meshToken?: string }) {
    const run = this.pairing.then(() => this.addMeshPeerNow(input));
    this.pairing = run.catch(() => undefined);
    return run;
  }

  private async addMeshPeerNow(input: { pairCode?: string; url?: string; ticket?: string; meshToken?: string }) {
    let pair: ReturnType<typeof parsePairCode> | undefined;
    try {
      if (input.pairCode) {
        pair = parsePhonePairInput(input.pairCode) ?? parsePairCode(input.pairCode);
      }
    } catch (e) {
      throw new MeshPeerError(errorMessage(e), "protocol");
    }
    const rawUrl = input.url ?? pair?.url;
    if (!rawUrl) throw new MeshPeerError("Provide a pairing code or a computer address.", "protocol");
    let peerUrl: string;
    try {
      peerUrl = normalizePodUrl(rawUrl);
    } catch (e) {
      throw new MeshPeerError(errorMessage(e), "protocol");
    }
    if (peerUrl === this.advertisedUrl || peerUrl === this.url) throw new MeshPeerError(`${peerUrl} is this pod. Pair with a different pod.`, "self");

    let token = input.meshToken;
    const ticket = input.ticket ?? pair?.ticket;
    if (ticket) {
      const doFetch = this.opts.fetch ?? globalThis.fetch.bind(globalThis);
      let res: Response;
      try {
        res = await doFetch(`${peerUrl}/api/pair/exchange`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ ticket, deviceName: this.config.podName, kind: "computer" }),
          signal: AbortSignal.timeout(15_000),
        });
      } catch (e) {
        throw new MeshPeerError(`Could not reach ${peerUrl}: ${errorMessage(e)}`, "unreachable");
      }
      const body = (await res.json().catch(() => undefined)) as { error?: string } | undefined;
      if (!res.ok) {
        throw new MeshPeerError(body?.error || `The other computer refused this pairing code (HTTP ${res.status}).`, "unauthorized");
      }
      let exchanged: PairExchangeResult;
      try {
        exchanged = PairExchangeResult.parse(body);
      } catch {
        throw new MeshPeerError("The other computer sent an invalid pairing response.", "protocol");
      }
      if (!exchanged.meshToken) {
        throw new MeshPeerError("This pairing code is for a phone, not a computer.", "unauthorized");
      }
      token = exchanged.meshToken;
    }

    if (token !== undefined && token.length < 8) throw new MeshPeerError("That mesh token is too short.", "protocol");

    const previousToken = this.config.meshToken;
    const meshTokenChanged = !!token && token !== previousToken;
    const hadPeer = this.mesh.hasPeer(peerUrl);
    if (token && meshTokenChanged) this.config.meshToken = token;
    this.mesh.addPeer(peerUrl, "manual");
    const rollback = (e: unknown): never => {
      if (meshTokenChanged) this.config.meshToken = previousToken;
      if (!hadPeer) this.mesh.removePeer(peerUrl);
      throw e instanceof MeshPeerError ? e : new MeshPeerError(errorMessage(e), "protocol");
    };
    // The heartbeat proves auth and the two-way link synchronously; the
    // chunked backfill then gets a short head start and keeps streaming
    // `mesh.sync.progress` in the background if the mesh is large.
    let run: ReturnType<SyncManager["startPeerSync"]>;
    try {
      run = this.mesh.startPeerSync(peerUrl);
      await run.handshake;
    } catch (e) {
      return rollback(e);
    }
    const waitMs = this.opts.addPeerWaitMs ?? 2000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let finished: (MeshSyncStats & { podId?: string; podName?: string }) | undefined;
    try {
      finished = await Promise.race([
        run.done,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), waitMs);
        }),
      ]);
    } catch (e) {
      return rollback(e);
    } finally {
      clearTimeout(timer);
    }
    const progress = run.progress();
    const stats = finished ?? { pulled: progress.pulledOps, pushed: progress.pushedOps, podId: progress.peerPodId, podName: progress.peerName };
    if (!finished) {
      run.done.catch((e) => this.logger.warn("initial mesh backfill failed", { peer: peerUrl, error: errorMessage(e) }));
    }
    if (meshTokenChanged) {
      storeMeshToken(this.config.dataDir, this.config.meshToken, {
        ownerToken: this.config.ownerToken,
        chromeToken: this.config.chromeToken,
      });
      if (this.config.meshTokenPinned) {
        this.logger.warn("joined a mesh with a new token, but HELM_MESH_TOKEN pins the old one at startup; update it to keep this pairing after a restart");
      }
      this.logger.info("adopted mesh token from joined pod", { peer: peerUrl });
    }
    this.meshPeers.upsert({ url: peerUrl, source: "manual", podId: stats.podId, podName: stats.podName });
    this.syncSharedPods();
    this.logger.info("mesh peer added", { peer: peerUrl, podId: stats.podId, pulled: stats.pulled, pushed: stats.pushed, syncing: !finished });
    return {
      ok: true as const,
      peerUrl,
      ...(stats.podId ? { podId: stats.podId } : {}),
      ...(stats.podName ? { podName: stats.podName } : {}),
      meshTokenChanged,
      syncedOps: { pulled: stats.pulled, pushed: stats.pushed },
      syncing: !finished,
      pods: this.core.listPods().pods,
    };
  }

  /** `mesh.remove_peer`: forget a peer live and on disk (heartbeats from it no longer re-add it). */
  removeMeshPeer(input: { url?: string; podId?: string }) {
    let url: string | undefined;
    if (input.url) {
      try {
        url = normalizePodUrl(input.url);
      } catch {
        url = input.url.replace(/\/$/, "");
      }
    }
    const podId = input.podId ?? (url ? this.mesh.peerStates().find((p) => p.baseUrl === url)?.podId : undefined);
    if (podId === this.core.podId) throw new MeshPeerError("You can't remove this pod from itself.", "self");
    const removed = new Set([...this.mesh.removePeers({ url, podId }), ...this.meshPeers.remove({ url, podId })]);
    const pod: PodNode | undefined = podId ? this.core.listPods().pods.find((p) => p.id === podId) : undefined;
    if (pod) {
      this.core.unregisterPod(pod.id);
      removed.add(pod.baseUrl);
    }
    if (!removed.size) throw new MeshPeerError(`No peer matches ${url ?? podId}.`, "protocol");
    this.continuity.announceComputers();
    this.syncSharedPods([...[...removed].map((u) => ({ url: u })), ...(podId ? [{ podId }] : [])]);
    return { ok: true as const, removed: [...removed], peers: this.mesh.peerStates(), pods: this.core.listPods().pods };
  }

  /** ACP harnesses detected on this pod (cached for a minute; `refresh` re-probes). */
  discoverAcp(refresh = false): Promise<AcpAgentInfo[]> {
    if (refresh || !this.acpCache || Date.now() - this.acpCache.at > 60_000) {
      this.acpCache = { at: Date.now(), agents: discoverAcpAgents({ env: this.env }) };
    }
    return this.acpCache.agents;
  }

  /** What AI apps, company AI accounts, and API keys are ready on this computer right now. */
  async aiReadiness(refresh = false): Promise<DaemonSystemOutput<"ai.readiness">> {
    if (refresh) {
      await this.harnessAccess.refresh().catch(() => []);
      this.harnessesChecked = true;
      await this.hubClient.refreshLlm(0).catch(() => undefined);
    } else if (this.opts.probeHarnesses && !this.harnessesChecked) {
      await this.checkHarnesses();
    }
    const knownByPreset = new Map(this.harnessAccess.list().map((item) => [item.preset, item]));
    const harnessOrder: readonly Harness[] = ["claude-acp", "codex-acp", "antigravity-acp", "gemini-acp", "opencode"];
    const harnesses = harnessOrder.map((preset) => {
      const installed = this.harnessAccess.isInstalled(preset);
      const known = knownByPreset.get(preset);
      const refused = this.harnessAccess.isRefused(preset);
      const viaHub = known?.via === "hub";
      const signedIn = Boolean(known && !refused);
      return {
        preset,
        label: HARNESS_LABEL[preset],
        installed,
        signedIn,
        viaHub,
        refused,
        signInCommand: HARNESS_SETUP[preset].signInCommand,
        installUrl: HARNESS_SETUP[preset].installUrl,
      };
    });

    const hubStatus = this.hubClient.getStatus();
    const hubConnected = Boolean(hubStatus.configured && hubStatus.config.enabled);
    const providerSpecs: readonly { provider: "anthropic" | "openai" | "gemini" | "openrouter"; label: string }[] = [
      { provider: "anthropic", label: "Anthropic" },
      { provider: "openai", label: "OpenAI" },
      { provider: "gemini", label: "Gemini" },
      { provider: "openrouter", label: "OpenRouter" },
    ];
    const apiProviders = providerSpecs.map(({ provider, label }) => {
      const defaultModel = DIRECT_PROVIDER_MODELS[provider][0]!.id;
      const configured = this.llm.canServe({ provider, model: defaultModel });
      const route = hubConnected ? this.hubClient.llmRoute(provider) : undefined;
      return {
        provider,
        label,
        configured,
        viaHub: Boolean(route?.ready),
        secretName: `${provider}_api_key`,
        defaultModel,
      };
    });

    const providesAi = apiProviders.some((item) => item.viaHub) || harnesses.some((item) => item.viaHub);
    const companyMessage = hubConnected && !providesAi
      ? hubStatus.config.agentMode === "never"
        ? "Company AI is turned off in Settings › Company."
        : hubStatus.error
          ? "Your company's server isn't answering right now."
          : undefined
      : undefined;

    const mainRole = this.core.getRole(DEFAULT_MAIN_AGENT_ID) ?? this.core.listRoles()[0];
    let currentModelReady = false;
    if (mainRole) {
      const cfg = mainRole.modelConfig;
      if (cfg.provider === "acp") {
        if (cfg.acpCommand) currentModelReady = true;
        else if (cfg.acpPreset && cfg.acpPreset !== "custom") {
          const entry = harnesses.find((item) => item.preset === cfg.acpPreset);
          currentModelReady = Boolean(entry && (entry.signedIn || entry.viaHub || (!this.opts.probeHarnesses && entry.installed && !entry.refused)));
        }
      } else {
        const effective = await modelForTurn(cfg, this.llm);
        currentModelReady = this.llm.canServe(effective);
      }
    }
    const ready = currentModelReady
      || harnesses.some((item) => item.signedIn || item.viaHub)
      || apiProviders.some((item) => item.configured);

    return {
      ready,
      currentModelReady,
      harnesses,
      apiProviders,
      company: {
        connected: hubConnected,
        mode: hubStatus.config.agentMode,
        providesAi,
        ...(companyMessage ? { message: companyMessage } : {}),
      },
    };
  }

  /* ================================ lifecycle ============================== */

  /** Bind one `Bun.serve` listener with the shared fetch + WebSocket handlers. Throws if the address can't be bound. */
  private listen(hostname: string, port: number): Server<WsData> {
    const daemon = this;
    return Bun.serve<WsData>({
      hostname,
      port,
      idleTimeout: HTTP_IDLE_SEC,
      // For clips and Cloud folder files, which are streamed to disk. `limitBody` holds every other route to its own, much lower limit;
      // the margin lets the clip route answer with a message, where Bun would send a bare 413.
      maxRequestBodySize: 2 * MAX_CLIP_UPLOAD_BYTES,
      fetch(req, server) {
        return daemon.fetch(req, server);
      },
      websocket: {
        maxPayloadLength: 16 * 1024 * 1024,
        backpressureLimit: WS_BACKPRESSURE_LIMIT,
        idleTimeout: 180,
        open(ws) {
          daemon.wsOpen(ws);
        },
        message(ws, message) {
          daemon.wsMessage(ws, message);
        },
        drain(ws) {
          if (ws.data.kind === "events") daemon.flushBacklog(ws, ws.data);
        },
        close(ws) {
          daemon.wsClose(ws);
        },
      },
    });
  }

  /** `hub.join`: this pod gets its own key, connects, and takes what the company set up. */
  async hubJoin(link: string, agreed: readonly string[]): Promise<HubStatus> {
    const status = await this.hubClient.join(link, agreed);
    if (!status.connected) return status;
    void this.hubSync.announceMesh().catch(() => undefined);
    await this.takeCompanySetup(agreed);
    return this.hubClient.getStatus();
  }

  /** What the company set up, right after this pod got on its Hub. */
  private async takeCompanySetup(agreed: readonly string[]): Promise<void> {
    try {
      const setupRes = await this.apps.sync.setupSync({ agreed: [...agreed] });
      if (setupRes.status.release !== null) {
        await this.apps.sync.updateCheck({}).catch(() => undefined);
      }
    } catch (e) {
      this.logger.info("company setup not applied after joining", { error: redactSecrets(errorMessage(e)) });
    }
  }

  /** `system.diagnostics_bundle`: runtime facts + the newest redacted diagnostic log lines. */
  diagnosticsBundle(limit = 200): PodDiagnosticsBundle {
    return {
      podId: this.core.podId,
      version: HELMD_VERSION,
      uptimeMs: Date.now() - this.startedAt,
      platform: process.platform,
      arch: process.arch,
      runtime: runtimeLabel(),
      logDir: this.diag.dir === null ? null : redactDiagText(this.diag.dir),
      entries: this.diag.tail(limit),
    };
  }

  diagnostics() {
    return diagnostics({
      core: this.core,
      secrets: this.secrets,
      mcpServers: () => this.mcpClients.list(),
      t3Code: this.t3Code,
      memoryProblems: this.oldMemory.problems,
    });
  }

  reloadConnectors(): void {
    this.githubPrWatcher.reload();
    void this.slack.reload().catch((e) => this.logger.warn("slack reload failed", { error: errorMessage(e) }));
  }

  private readonly pendingMeshReconcile = new Set<"automations">();

  /** Coalesce a burst of replicated ops into one reconcile. */
  private scheduleMeshReconcile(kind: "automations"): void {
    if (this.pendingMeshReconcile.has(kind)) return;
    this.pendingMeshReconcile.add(kind);
    setTimeout(() => {
      this.pendingMeshReconcile.delete(kind);
      this.reconcileMesh(kind);
    }, 0);
  }

  /** Import personal Automations replicated through the mesh (and backfill local ones). */
  reconcileMesh(kind?: "automations"): void {
    if (!kind || kind === "automations") {
      try {
        this.automationStore.reconcilePersonalFromMesh();
      } catch (e) {
        this.logger.warn("automations mesh reconcile failed", { error: errorMessage(e) });
      }
    }
  }

  async start(): Promise<this> {
    const auto = isAutoHost(this.config.host);
    const host = auto ? "127.0.0.1" : this.config.host;
    this.server = this.listen(host, this.config.port);
    this.servers = [{ server: this.server, host, kind: auto ? "loopback" : "explicit" }];
    await this.seedMainAgent();
    this.internalEvents.start(this.opts.background !== false);
    this.runtime.start();
    this.continuity.start(this.opts.background !== false || !!this.opts.runTiming);
    this.t3McpWatcher.start();
    this.apps.runtime.startSchemaWatch();
    await Promise.all([this.cdpBrowser.detect(), this.setupTailscale()]);
    this.mesh.registerSelf();
    this.publishSelfFacts();
    this.reconcileMesh();
    this.syncSharedPods();
    this.startTailscaleWatch();
    if (this.opts.background !== false) {
      // Warm the T3 Code project list so the first chat turn's prompt already names projects (fire-and-forget).
      if (this.t3Code.activeServer()) void this.t3Code.status().catch(() => undefined);
      this.mesh.start();
      this.autoCorrector.start();
      const interval = Number(this.env.HELM_UPDATE_CHECK_MS ?? 15 * 60_000);
      this.updates.start(Number.isFinite(interval) && interval >= 0 && interval <= 2_147_483_647 ? interval : 15 * 60_000, process.env.NODE_ENV !== "test");
      this.triggers.start();
      this.pruneAutomationRuns();
      this.retentionTimer = setInterval(() => this.pruneAutomationRuns(), 24 * 60 * 60_000);
      this.hubClient.start();
      this.hubSync.start();
      this.githubPrWatcher.start();
      void this.slack.startSocketMode().catch((e) => this.logger.warn("slack startup failed", { error: errorMessage(e) }));
    }
    if (this.cliLoginAgreed) void this.takeCompanySetup(this.cliLoginAgreed);
    void this.checkHarnesses();
    this.harnessTimer = setInterval(() => void this.checkHarnesses(), HARNESS_CHECK_MS);
    this.heartbeatTimer = setInterval(() => this.hub.publish({ type: "heartbeat" }), HEARTBEAT_MS);
    this.logger.info("helmd listening", {
      area: "app", urls: this.listeners.map((l) => l.url), advertiseUrl: this.advertisedUrl, podId: this.core.podId, mode: this.mesh.mode,
      version: HELMD_VERSION, platform: process.platform, arch: process.arch, runtime: runtimeLabel(),
    });
    return this;
  }

  private harnessesChecked = false;

  /** Look which harnesses can run here now, and put a change in this pod's record for the others. */
  private checkHarnesses(): Promise<void> {
    if (!this.opts.probeHarnesses) return Promise.resolve();
    if (this.harnessChecking) {
      this.harnessCheckAgain = true;
      return this.harnessChecking;
    }
    const run = (async () => {
      do {
        this.harnessCheckAgain = false;
        const tools = this.keepToolsOnHub();
        const wasChecked = this.harnessesChecked;
        const before = JSON.stringify(this.harnessAccess.list());
        try {
          const next = JSON.stringify(await this.harnessAccess.refresh());
          this.harnessesChecked = true;
          if (next !== before) this.mesh.registerSelf();
          this.computers.publish();
          if (!wasChecked || next !== before) {
            this.publishSelfFacts();
            this.continuity.news();
            if (this.hubSync.active) void this.hubSync.announceMesh().catch(() => undefined);
          }
        } catch (e) {
          this.logger.warn("harness check failed", { error: errorMessage(e) });
        }
        await tools;
      } while (this.harnessCheckAgain && this.server);
    })().finally(() => {
      this.harnessChecking = undefined;
    });
    return (this.harnessChecking = run);
  }

  /** A CLI without the Hub is a nuisance, and no reason for helmd to stop. Said once, as this runs every few minutes. */
  private async keepToolsOnHub(): Promise<void> {
    if (!(this.env.HOME ?? this.env.USERPROFILE)) return;
    await keepToolsOnHub({
      env: { ...this.env, HELM_DATA_DIR: this.config.dataDir }, hub: this.hubClient, access: this.harnessAccess,
      changed: (tool, url) => {
        this.toolFailures.delete(tool);
        this.logger.info(url ? "a coding CLI uses another provider of the Hub" : "a coding CLI has its own settings back", { area: "hub", tool, ...(url && { url }) });
      },
      failed: (tool, { message }) => {
        if (this.toolFailures.get(tool) !== message) this.logger.warn(`${tool} is not set up for the Hub`, { area: "hub", error: message });
        this.toolFailures.set(tool, message);
      },
    });
  }

  private pruneAutomationRuns(): void {
    try {
      const before = new Date(this.core.clock().getTime() - AUTOMATION_RUN_RETENTION_MS).toISOString();
      const removed = this.core.automationRuns.pruneOld(before, AUTOMATION_RUNS_KEPT);
      if (removed) this.logger.info("pruned old automation runs", { removed });
    } catch (e) {
      this.logger.warn("automation run pruning failed", { error: errorMessage(e) });
    }
  }

  /** Out-of-the-box setup on a pod with no agents: the canonical Helm agent + catch-all rule (see `HelmCore.ensureDefaultMainAgent`). */
  private async seedMainAgent(): Promise<void> {
    if (this.opts.seedMainAgent === false || this.env.HELM_SEED_MAIN_AGENT === "0") return;
    try {
      if (this.core.refreshShippedInstructions()) this.logger.info("updated Helm's instructions to the current shipped text");
      const slackConnected = this.slack.configured.socketMode || this.slack.configured.canPost || this.slackSession.status().connected
        || Boolean(this.config.slack.botUserId || this.config.slack.ownerUserId);
      if (this.core.needsDefaultMainAgent()) {
        const modelConfig = this.opts.mainAgentModel
          ?? chooseMainAgentModel(await discoverAcpAgents({ env: this.env, probeVersions: false }), this.env);
        const seeded = this.core.ensureDefaultMainAgent({ modelConfig });
        if (seeded.created) this.logger.info("seeded canonical Helm agent", { roleId: seeded.role?.id, provider: modelConfig.provider, acpPreset: modelConfig.acpPreset });
      }
      this.core.seedSlackTrigger({ onlyIfConnected: !slackConnected });
    } catch (e) {
      this.logger.warn("Helm agent seeding failed", { error: errorMessage(e) });
    }
  }

  /** A new helmd starts as soon as this one stops. */
  private restarting = false;

  /** `restarting`: a new helmd starts right away and goes on with the running turns; otherwise other computers may. */
  async stop({ restarting = this.restarting }: { restarting?: boolean } = {}): Promise<void> {
    if (this.server) this.logger.info("helmd stopping", { area: "app", podId: this.core.podId, uptimeMs: Date.now() - this.startedAt });
    clearInterval(this.heartbeatTimer);
    clearInterval(this.harnessTimer);
    clearInterval(this.retentionTimer);
    clearTimeout(this.tailscaleWatchTimer);
    this.tailscaleWatchTimer = undefined;
    await this.continuity.stop({ restarting });
    for (const u of this.unsubs.splice(0)) u();
    this.updates.stop();
    this.internalEvents.stop();
    this.autoCorrector.stop();
    this.runtime.stop();
    this.harnessAccess.stop();
    this.antigravityProxy.stop();
    this.secretRequests.stop();
    this.mesh.stop();
    this.triggers.stop();
    this.hubClient.stop();
    this.hubSync.stop();
    this.githubPrWatcher.stop();
    this.slack.stop();
    this.memoryWriter.stop();
    this.oldMemory.stop();
    this.chatTitler.stop();
    this.ardiaHub.shutdown();
    this.appLink.shutdown();
    this.apps.runtime.stopSchemaWatch();
    await this.t3McpWatcher.stop();
    this.mcpClients.close();
    this.mcpOAuth.close();
    await Promise.all([this.cdpBrowser.stop(), this.publicBrowser?.stop(), this.appLook.close()]);
    for (const { server } of this.servers.splice(0)) server.stop(true);
    this.server = undefined;
    this.pairingStore.close();
    if (this.config.dbPath === ":memory:") this.attachments.destroy();
    if (this.ownsCore) this.core.close();
    this.folder?.release();
  }

  /* ================================= fetch ================================= */

  private ownPorts(): number[] {
    const ports = this.listeners.map((l) => l.port).filter((p) => p > 0);
    return ports.length ? ports : (this.config.port > 0 ? [this.config.port] : []);
  }

  private fetch(req: Request, server: Server<WsData>): Response | Promise<Response> | undefined {
    const url = new URL(req.url);
    const ip = server.requestIP(req)?.address;
    const ownPorts = this.ownPorts();
    if (url.pathname === "/ws" || url.pathname === "/ws/events") {
      if (!isAllowedOrigin(req.headers.get("origin"), this.config, ownPorts)) return new Response("Forbidden origin", { status: 403 });
      const auth = authenticateOwnerInfo(req, ip, this.config, {
        allowQueryToken: true,
        ownPorts,
        verifyDeviceToken: (token) => this.pairingStore.verifyDeviceToken(token),
      });
      const routeKey: DeclaredRouteKey = url.pathname === "/ws" ? "WS /ws" : "WS /ws/events";
      const gate = checkCallerRouteAccess(routeKey, auth);
      if (!gate.ok) return new Response(gate.status === 401 ? "Unauthorized" : gate.error, { status: gate.status });
      const q = url.searchParams;
      const metadata = ClientUpdateRegistration.safeParse({
        clientId: q.get("clientId"), clientKind: q.get("clientKind"), version: q.get("clientVersion"),
        platform: q.get("clientPlatform"), hostname: q.get("clientHostname") ?? undefined,
        canSelfUpdate: q.get("canSelfUpdate") === "true",
      });
      if (auth.authSource === "owner_token" && metadata.success && metadata.data.clientKind === "mobile") {
        this.pairingStore.recordLegacyFullAccessPhone({
          name: metadata.data.hostname,
          clientId: metadata.data.clientId,
        });
      }
      if (server.upgrade(req, { data: { kind: "events", local: isLoopbackAddress(ip) && isLoopbackHost(req.headers.get("host")), callerKind: auth.callerKind, authSource: auth.authSource, deviceId: auth.device?.id, client: metadata.success ? metadata.data : undefined } })) return undefined;
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    if (url.pathname === "/ws/chrome-ext") {
      // The plugin of Helm in Ardia. The address keeps its old name: an Ardia that was open during an update still runs the plugin that dials it.
      const origin = req.headers.get("origin");
      // Helm's Chrome extension is gone. One that is still installed, when told no (wsOpen), stops dialling until Chrome starts its worker again; after a 403 it would keep retrying.
      const retired = !!origin?.startsWith("chrome-extension://");
      if (!retired && !isAllowedOrigin(origin, this.config, ownPorts)) return new Response("Forbidden origin", { status: 403 });
      // Authentication happens in the `hello` frame.
      if (server.upgrade(req, { data: { kind: retired ? "retired" : "ardia" } })) return undefined;
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    if (url.pathname === "/ws/desktop") {
      // The Helm app on this computer only, never a page: browsers always send an Origin here. It signs in with `hello`.
      if (req.headers.get("origin") || !isLoopbackAddress(ip) || !isLoopbackHost(req.headers.get("host"))) return new Response("Forbidden", { status: 403 });
      if (server.upgrade(req, { data: { kind: "desktop" } })) return undefined;
      return new Response("Expected WebSocket upgrade", { status: 426 });
    }
    return this.app.fetch(req, { ip, allowSecretWait: () => server.timeout(req, 0), bodyArriving: () => server.timeout(req, HTTP_IDLE_SEC) });
  }

  /* ================================ websocket ============================== */

  private sendFrame(ws: ServerWebSocket<WsData>, frame: HelmServerFrame): void {
    try {
      this.sendText(ws, JSON.stringify(frame));
    } catch {
      // socket closing
    }
  }

  /**
   * Send on an events socket. A dropped message closes it: clients accept sequence gaps, so on an open socket they would
   * never learn that an event (or RPC result) is missing. On reconnect they resume from `sinceSeq` and refetch.
   */
  private sendText(ws: ServerWebSocket<WsData>, text: string): void {
    if (ws.readyState === WebSocket.OPEN && ws.send(text) === 0) this.dropSlowClient(ws);
  }

  /** `terminate`, not `close`: a close frame would wait behind the megabytes the client is not reading. Runs `wsClose`. */
  private dropSlowClient(ws: ServerWebSocket<WsData>): void {
    this.logger.warn("closing event socket: client too slow", { bufferedBytes: ws.getBufferedAmount() });
    ws.terminate();
  }

  private sendLive(ws: ServerWebSocket<WsData>, data: Extract<WsData, { kind: "events" }>, text: string): void {
    if (!data.backlog) return this.sendText(ws, text);
    // Clients skip any seq at or below the last one seen, so live events must wait for the replay ahead of them.
    data.backlog.queue.push(text);
    data.backlog.liveChars += text.length;
    if (data.backlog.liveChars > WS_BACKPRESSURE_LIMIT) this.dropSlowClient(ws);
  }

  /** Send backlog until the socket is full enough; `drain` calls again once the client has read some. */
  private flushBacklog(ws: ServerWebSocket<WsData>, data: Extract<WsData, { kind: "events" }>): void {
    while (data.backlog && ws.getBufferedAmount() < WS_BACKLOG_HIGH_WATER) {
      const item = data.backlog.queue.shift();
      if (item === undefined) data.backlog = undefined;
      else if (typeof item !== "string") this.sendFrame(ws, item);
      else {
        data.backlog.liveChars -= item.length;
        this.sendText(ws, item);
      }
    }
  }

  private wsOpen(ws: ServerWebSocket<WsData>): void {
    if (ws.data.kind === "retired") {
      ws.send(JSON.stringify({ type: "auth_failed", reason: RETIRED_EXTENSION } satisfies ArdiaMessage));
      ws.close(4004, "auth");
      return;
    }
    if (ws.data.kind === "ardia") {
      this.ardiaHub.open(ws as unknown as HubSocket);
      return;
    }
    if (ws.data.kind === "desktop") {
      this.appLink.open(ws as unknown as LinkSocket);
      return;
    }
    if (ws.data.kind === "events" && ws.data.deviceId) {
      let set = this.deviceSockets.get(ws.data.deviceId);
      if (!set) {
        set = new Set();
        this.deviceSockets.set(ws.data.deviceId, set);
      }
      set.add(ws);
    }
    if (ws.data.kind === "events" && ws.data.authSource === "owner_token") {
      this.ownerTokenSockets.add(ws);
    }
    this.sendFrame(ws, { kind: "hello", podId: this.core.podId, serverVersion: HELMD_VERSION, protocolVersion: PROTOCOL_VERSION, streamId: this.streamId, seq: this.hub.lastSeq });
  }

  private wsMessage(ws: ServerWebSocket<WsData>, message: string | Buffer): void {
    const data = ws.data;
    if (data.kind === "retired") return;
    if (data.kind === "ardia") {
      this.ardiaHub.message(ws as unknown as HubSocket, message);
      return;
    }
    if (data.kind === "desktop") {
      this.appLink.message(ws as unknown as LinkSocket, message);
      return;
    }
    let frame: HelmClientFrame;
    try {
      frame = HelmClientFrame.parse(JSON.parse(typeof message === "string" ? message : message.toString("utf8")));
    } catch (e) {
      const id = (() => {
        try {
          return String((JSON.parse(String(message)) as { request?: { id?: string } }).request?.id ?? "");
        } catch {
          return "";
        }
      })();
      if (id) this.sendFrame(ws, { kind: "rpc_result", response: { id, ok: false, error: { code: "bad_request", message: errorMessage(e) } } });
      return;
    }
    if (frame.kind === "subscribe") {
      data.unsub?.();
      data.topics = new Set(frame.topics);
      this.appLink.plugin(ws, data.topics.has("desktop"));
      const missed = frame.sinceSeq === undefined ? [] : this.hub.replay(frame.sinceSeq, data.topics);
      const fit = toolValueBudget(LIVE_TOOL_BUDGET_CHARS);
      const live: HelmStreamEvent = { type: "message.live", messages: [...this.runtime.liveMessages(fit), ...this.continuity.liveMessages(fit)] };
      const held = this.continuity.heldEvent();
      for (const event of held.runIds.length ? [live, held] : [live]) {
        if (matchesTopics(event, data.topics)) missed.push({ kind: "event", seq: this.hub.lastSeq, at: new Date().toISOString(), event });
      }
      if (data.backlog) for (const f of missed) data.backlog.queue.push(f);
      else if (missed.length) data.backlog = { queue: missed, liveChars: 0 };
      data.unsub = this.hub.subscribe((f, json) => {
        if (f.event.type === "system.update.client_command" &&
            (!data.client?.canSelfUpdate || data.client.clientKind !== "desktop" ||
             (f.event.command.targetClientIds && !f.event.command.targetClientIds.includes(data.client.clientId)))) return;
        if (matchesTopics(f.event, data.topics)) this.sendLive(ws, data, json());
      });
      if (data.client) this.updates.registerClient(data.client, ws);
      // Last, so that a socket closed from here has everything above to clean up.
      this.flushBacklog(ws, data);
    } else if (frame.kind === "unsubscribe") {
      if (!frame.topics.length) {
        data.unsub?.();
        data.unsub = undefined;
        if (data.client) this.updates.unregisterClient(data.client.clientId, ws);
      } else {
        for (const t of frame.topics) data.topics?.delete(t);
      }
    } else if (frame.kind === "rpc") {
      void handleRpc(this, frame.request, {
        actorId: "owner",
        actorType: "owner",
        actorName: "Owner",
        local: data.local,
        callerKind: data.callerKind ?? "owner",
        deviceId: data.deviceId,
        updateClientId: data.client?.clientId,
      }).then((response) =>
        this.sendFrame(ws, { kind: "rpc_result", response }),
      );
    }
  }

  private wsClose(ws: ServerWebSocket<WsData>): void {
    const data = ws.data;
    if (data.kind === "retired") return;
    if (data.kind === "ardia") this.ardiaHub.close(ws as unknown as HubSocket);
    else if (data.kind === "desktop") this.appLink.close(ws as unknown as LinkSocket);
    else {
      data.unsub?.();
      this.appLink.plugin(ws, false);
      data.backlog = undefined;
      if (data.deviceId) {
        const set = this.deviceSockets.get(data.deviceId);
        set?.delete(ws);
        if (set && set.size === 0) this.deviceSockets.delete(data.deviceId);
      }
      if (data.authSource === "owner_token") {
        this.ownerTokenSockets.delete(ws);
      }
      if (data.client) this.updates.unregisterClient(data.client.clientId, ws);
    }
  }

  /* ================================= routes ================================ */

  private buildApp(): Hono<Env> {
    const app = new Hono<Env>();
    const cfg = this.config;

    // CORS strictly for this helmd's own served origin and explicitly configured allowedOrigins.
    app.use("*", async (c, next) => {
      const origin = c.req.header("origin") ?? null;
      const allowed = origin && isAllowedOrigin(origin, cfg, this.ownPorts());
      if (c.req.method === "OPTIONS") {
        if (!allowed) return c.body(null, 403);
        return c.body(null, 204, {
          "access-control-allow-origin": origin,
          "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
          "access-control-allow-headers": "content-type, authorization, x-helm-scope, idempotency-key, mcp-session-id, mcp-protocol-version, last-event-id, x-helm-client-id",
          "access-control-max-age": "600",
          vary: "origin",
        });
      }
      await next();
      if (allowed) {
        c.res.headers.set("access-control-allow-origin", origin);
        c.res.headers.set("access-control-expose-headers", "mcp-session-id");
        c.res.headers.append("vary", "origin");
      }
    });

    // No page may show what helmd answers in a frame: a picture of that page would show it too.
    app.use("*", async (c, next) => {
      await next();
      if (!c.res.headers.has("x-frame-options") && !c.res.headers.get("content-security-policy")?.includes("frame-ancestors")) c.res.headers.set("x-frame-options", "DENY");
    });

    // Before every route, so none can read a body without a limit.
    app.use("*", limitBody((path) =>
      path === CLIP_UPLOAD_PATH || path === ANTIGRAVITY_PROXY_PREFIX || path.startsWith(`${ANTIGRAVITY_PROXY_PREFIX}/`) ? Infinity // route enforces its own after auth
      : path === "/api/files/content" ? MAX_SYNC_FILE_BYTES
      : DEFAULT_MAX_BODY_BYTES));

    const trackedByReq = new WeakMap<Request, { signal?: AbortSignal; controller?: AbortController; release: () => void }>();

    // Single enforcement point for in-flight HTTP request & stream cancellation: whenever any route
    // authenticates via `requireRoute`, rotating the main key or signing out that device immediately
    // aborts its upload/async work AND cuts off any outgoing streaming response body.
    app.use("*", async (c, next) => {
      try {
        await next();
      } finally {
        const tracked = trackedByReq.get(c.req.raw);
        if (tracked) {
          if (tracked.controller?.signal.aborted) {
            tracked.release();
            c.res = new Response(
              new ReadableStream<Uint8Array>({
                start(ctrl) {
                  ctrl.error(tracked.controller!.signal.reason ?? new Error("Auth revoked"));
                },
              }),
              { status: 401 },
            );
          } else if (tracked.signal && c.res?.body && c.req.path !== "/api/rpc") { // an RPC reply is complete in memory: it keeps its length
            const origRes = c.res;
            const origBody = origRes.body!;
            c.res = new Response(abortableReadableStream(origBody, tracked.signal, tracked.release), {
              status: origRes.status,
              statusText: origRes.statusText,
              headers: origRes.headers,
            });
          } else {
            tracked.release();
          }
        }
      }
    });

    const verifyDeviceToken = (token: string) => this.pairingStore.verifyDeviceToken(token);
    const ownerInfo = (c: Context<Env>, opts: { requireBearer?: boolean; allowQueryToken?: boolean } = {}): OwnerAuthResult =>
      authenticateOwnerInfo(c.req.raw, c.env?.ip, cfg, { ...opts, ownPorts: this.ownPorts(), verifyDeviceToken });
    const unauthorized = (c: Context<Env>) => c.json({ error: "unauthorized" }, 401);
    const requireRoute = (
      c: Context<Env>,
      route: DeclaredRouteKey,
      opts: { requireBearer?: boolean; allowQueryToken?: boolean } = {},
    ): { ok: true; auth: OwnerAuthResult; signal?: AbortSignal; controller?: AbortController } | { ok: false; res: Response } => {
      const check = checkCallerRouteAccess(route, ownerInfo(c, opts));
      if (!check.ok) {
        // `signed_out` (the Hub's word for it too) is what makes a phone delete what it holds. Nothing else does.
        const bearer = check.status === 401 ? bearerOf(c.req.raw) : null;
        const signedOut = Boolean(bearer && this.pairingStore.wasSignedOut(bearer));
        return { ok: false, res: c.json({ error: check.error, ...(signedOut && { code: "signed_out" }) }, check.status) };
      }
      let tracked = trackedByReq.get(c.req.raw);
      if (!tracked && (check.auth.device?.id || check.auth.authSource === "owner_token")) {
        tracked = this.trackRequestSignal(
          { deviceId: check.auth.device?.id, ownerToken: check.auth.authSource === "owner_token" },
          c.req.raw.signal,
        );
        trackedByReq.set(c.req.raw, tracked);
      }
      return { ok: true, auth: check.auth, signal: tracked?.signal ?? c.req.raw.signal, controller: tracked?.controller };
    };

    /* -------------- Internal loopback Gemini proxy for `agy` -------------- */
    const handleAntigravityProxy = (c: Context<Env>) => {
      // Token auth runs before any body byte is read or connection timer is extended (`onActivity`).
      return this.antigravityProxy.handle(c.req.raw, c.env?.ip, { onActivity: () => c.env?.allowSecretWait?.() });
    };
    app.all(`${ANTIGRAVITY_PROXY_PREFIX}/*`, handleAntigravityProxy);

    /* ---------------------- One-time pairing exchange --------------------- */
    const isHelmPairOrigin = (origin: string | null, host: string | null): boolean =>
      !origin || isOwnPage(origin, host) || /^(?:tauri:\/\/localhost|https?:\/\/tauri\.localhost)$/i.test(origin);

    app.post("/api/pair/exchange", async (c) => {
      c.header("Cache-Control", "no-store");
      // Reject cross-origin and non-JSON simple requests BEFORE touching rate limits.
      const origin = c.req.header("origin") ?? null;
      const host = c.req.header("host") ?? null;
      if (!isHelmPairOrigin(origin, host)) {
        return c.json({ error: "Only Helm can exchange pairing codes." }, 403);
      }
      const mediaType = (c.req.header("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
      if (mediaType !== "application/json") {
        return c.json({ error: "Pairing requests must use application/json." }, 415);
      }
      const raw = await readJson(c.req.raw).catch(() => undefined);
      const parsed = PairExchangeInput.safeParse(raw);
      if (!parsed.success) {
        return c.json({ error: "Invalid pairing request." }, 400);
      }
      const ip = c.env?.ip || "unknown";
      const ticketKey = hashPairingKey(parsed.data.ticket.trim());
      // A valid pending ticket always works within its 10-minute window so strangers can never lock out the person.
      const validPending = this.pairingStore.hasPendingValidTicket(parsed.data.ticket, parsed.data.kind);
      if (!validPending) {
        const pre = this.pairingRateLimiter.checkBlocked(ip, ticketKey);
        if (pre.blocked) {
          c.header("Retry-After", String(pre.retryAfterSec));
          return c.json({ error: "Too many wrong pairing attempts. Wait a moment and try again." }, 429);
        }
      }
      const outcome = this.pairingStore.exchangeTicket(
        parsed.data.ticket,
        parsed.data.deviceName,
        parsed.data.kind,
        undefined,
        parsed.data.clientId,
        parsed.data.clientProof,
      );
      if (!outcome.ok) {
        const rl = this.pairingRateLimiter.recordFailure(ip, ticketKey);
        if (rl.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, rl.delayMs));
        }
        if (rl.blocked) {
          c.header("Retry-After", String(rl.retryAfterSec));
          return c.json({ error: "Too many wrong pairing attempts. Wait a moment and try again." }, 429);
        }
        return c.json({ error: outcome.error }, outcome.status);
      }
      this.pairingRateLimiter.recordSuccess(ip, ticketKey);
      this.hub.publish({
        type: "mesh.ticket.used",
        ticketId: outcome.ticketId,
        deviceId: outcome.deviceId,
        deviceName: outcome.deviceName,
        kind: outcome.kind,
      });
      return c.json(
        {
          podId: this.core.podId,
          podName: this.config.podName,
          advertiseUrl: this.advertisedUrl,
          deviceId: outcome.deviceId,
          deviceName: outcome.deviceName,
          kind: outcome.kind,
          token: outcome.token,
          ...(outcome.kind === "computer" ? { meshToken: this.config.meshToken } : {}),
        } satisfies PairExchangeResult,
        201,
      );
    });

    /* ------------------------------- health ------------------------------- */
    const health = (c: Context<Env>) => {
      const base = {
        ok: true,
        service: "helmd",
        podId: this.core.podId,
        version: HELMD_VERSION,
        coreVersion: HELM_CORE_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      };
      if (!ownerInfo(c).ok) return c.json(base);
      // Its own: runs are synced, and what other computers work on says nothing about this one.
      const active = this.core.listActiveRuns().filter((run) => run.podId === this.core.podId);
      return c.json({
        ...base,
        name: cfg.podName,
        url: this.url,
        listen: this.listeners.map((l) => l.url),
        advertiseUrl: this.advertisedUrl,
        mode: this.mesh.mode,
        activeRuns: active.length,
        /** Work without a run of its own, which stopping helmd would also cut off. */
        activeJobs: this.automationRunner.running,
        runs: active.map((r) => ({ id: r.id, agentId: r.agentId, status: r.status, costUsd: r.estimatedCostUsd })),
        browser: {
          capabilities: this.browser.localCapabilities(),
          ardia: this.ardiaHub.status(),
          managedPlaywright: { available: this.cdpBrowser.available, running: this.cdpBrowser.running },
        },
        peers: this.mesh.peerStates(),
        pods: this.core.listPods().pods.map((p) => ({ id: p.id, name: p.name, status: p.status, browsers: p.capabilities.browsers })),
        connectors: {
          slack: { ...this.slack.configured, socket: this.slack.connectionStatus },
          github: { configured: this.github.configured },
        },
        stream: { lastSeq: this.hub.lastSeq },
      });
    };
    app.get("/health", health);
    app.get("/api/health", health);

    /* ------------------------------- Clips -------------------------------- */
    app.post(CLIP_UPLOAD_PATH, async (c) => {
      const gate = requireRoute(c, "POST /api/clips/upload");
      if (!gate.ok) return gate.res;
      // Bun's idle timeout would end a slow upload that is still arriving; `receiveUpload` notices a dead one itself.
      c.env?.allowSecretWait?.();
      try {
        return c.json({ clip: await this.clips.receiveUpload(c.req.raw, gate.signal) }, 201);
      } catch (e) {
        if (gate.signal?.aborted) return c.json({ error: "unauthorized" }, 401);
        this.logger.warn("clip upload failed", { area: "clips", error: errorMessage(e) });
        return c.json({ error: errorMessage(e) }, e instanceof ClipUploadError ? e.status : 400);
      }
    });

    /* ------------------------------ Attachments ----------------------------- */
    app.post("/api/attachments/upload", async (c) => {
      const gate = requireRoute(c, "POST /api/attachments/upload");
      if (!gate.ok) return gate.res;
      // Refuse an oversized body before buffering it (the multipart framing adds a little to the file).
      if (Number(c.req.header("content-length") ?? 0) > MAX_ATTACHMENT_BYTES + 64 * 1024) return c.json({ error: new AttachmentTooLargeError().message }, 413);
      c.env?.allowSecretWait?.();
      try {
        const form = await raceAbort(c.req.formData(), gate.signal);
        if (gate.signal?.aborted) return c.json({ error: "unauthorized" }, 401);
        const file = form.get("file");
        if (!(file instanceof Blob)) return c.json({ error: "missing file" }, 400);
        if (file.size > MAX_ATTACHMENT_BYTES) throw new AttachmentTooLargeError();
        const text = (field: string) => {
          const value = form.get(field);
          return typeof value === "string" && value.trim() ? value : undefined;
        };
        const bytes = new Uint8Array(await raceAbort(file.arrayBuffer(), gate.signal));
        if (gate.signal?.aborted) return c.json({ error: "unauthorized" }, 401);
        const attachment = this.attachments.save({
          bytes,
          name: text("name") ?? (file as File).name ?? "",
          mimeType: text("mimeType") ?? file.type,
        });
        return c.json({ attachment }, 201);
      } catch (e) {
        if (gate.signal?.aborted) return c.json({ error: "unauthorized" }, 401);
        if (isDiskFullError(e)) return c.json({ error: DISK_FULL_MESSAGE }, 507);
        return c.json({ error: errorMessage(e) }, e instanceof AttachmentTooLargeError ? 413 : 400);
      }
    });

    // `<img>` tags cannot send headers, so remote pods accept `?token=` here.
    app.get("/api/attachments/:id", async (c) => {
      const gate = requireRoute(c, "GET /api/attachments/:id", { allowQueryToken: true });
      if (!gate.ok) return gate.res;
      const id = c.req.param("id");
      let file = this.attachments.get(id);
      if (!file) {
        await this.hubSync.pullAttachmentOnDemand(id);
        file = this.attachments.get(id);
      }
      if (!file) return c.json({ error: "attachment not found" }, 404);
      return new Response(Bun.file(file.path), { headers: attachmentHeaders(file) });
    });

    /* --------------------------- Workspace Files ---------------------------- */
    // Used by Helm Mobile & agents to browse, upload, and download synced Cloud folder files.
    app.get("/api/files/list", (c) => {
      const gate = requireRoute(c, "GET /api/files/list");
      if (!gate.ok) return gate.res;
      const dir = c.req.query("path") ?? "";
      const root = this.hubSync.getCloudFolderPath();
      try {
        this.hubSync.requireCloudFolder();
        const entries = listWorkspaceDirectory(root, dir);
        return c.json({ dir: dir.replace(/^\/+|\/+$/g, ""), folderPath: root, entries });
      } catch (e) {
        return c.json({ error: errorMessage(e) }, 400);
      }
    });

    app.get("/api/files/content", async (c) => {
      const gate = requireRoute(c, "GET /api/files/content", { allowQueryToken: true });
      if (!gate.ok) return gate.res;
      const rawPath = c.req.query("path");
      const clean = rawPath ? normalizeRelativePosixPath(rawPath) : null;
      if (!clean) return c.json({ error: "invalid file path" }, 400);
      const abs = resolveSafeLocalPath(this.hubSync.getCloudFolderPath(), clean);
      if (!abs) return c.json({ error: "invalid file path" }, 400);
      let ready = false;
      try {
        ready = statSync(abs).isFile();
      } catch {
        ready = false;
      }
      try {
        if (!ready) await this.hubSync.ensureWorkspaceFileReady(clean);
      } catch (e) {
        return c.json({ error: errorMessage(e) }, 409);
      }
      try {
        const st = statSync(abs);
        if (!st.isFile()) return c.json({ error: "file not found" }, 404);
        const name = clean.split("/").at(-1) ?? "file";
        const mimeType = Bun.file(abs).type.split(";", 1)[0]?.trim() || "application/octet-stream";
        return new Response(Bun.file(abs), {
          status: 200,
          headers: { ...attachmentHeaders({ name, mimeType }), "content-length": String(st.size) },
        });
      } catch {
        return c.json({ error: "file not found" }, 404);
      }
    });

    // Only for new files: a phone's list of the folder can be old, and what it replaced would be gone on every machine.
    app.put("/api/files/content", async (c) => {
      const gate = requireRoute(c, "PUT /api/files/content");
      if (!gate.ok) return gate.res;
      const rawPath = c.req.query("path");
      const clean = rawPath ? normalizeRelativePosixPath(rawPath) : null;
      if (!clean) return c.json({ error: "invalid file path" }, 400);
      const abs = resolveSafeLocalPath(this.hubSync.getCloudFolderPath(), clean);
      if (!abs) return c.json({ error: "invalid file path" }, 400);
      const bodyArriving = c.env?.bodyArriving;
      const rawBody = c.req.raw.body;
      const body = rawBody && gate.signal ? abortableReadableStream(rawBody, gate.signal) : rawBody;
      const chunks = async function* () {
        if (gate.signal?.aborted) throw gate.signal.reason ?? new Error("Auth revoked");
        for await (const chunk of body ?? []) {
          if (gate.signal?.aborted) throw gate.signal.reason ?? new Error("Auth revoked");
          bodyArriving?.();
          yield chunk;
        }
        if (gate.signal?.aborted) throw gate.signal.reason ?? new Error("Auth revoked");
      };
      let claimed = false;
      let taken = false;
      try {
        this.hubSync.requireCloudFolder();
        const sizeBytes = await saveFile(abs, chunks(), {
          beforeReplace: () => {
            if (gate.signal?.aborted) throw gate.signal.reason ?? new Error("Auth revoked");
            this.hubSync.requireCloudFolder();
            claimed ||= claimNewFile(abs); // once: this runs again when Windows has the file locked
            taken = !claimed;
            if (taken) throw new Error(`${clean} already exists`);
          },
        });
        void this.hubSync.syncNow().catch(() => undefined);
        return c.json({ ok: true, path: clean, sizeBytes }, 201);
      } catch (e) {
        if (claimed) rmSync(abs, { force: true });
        if (gate.signal?.aborted) return c.json({ error: "unauthorized" }, 401);
        if (isDiskFullError(e)) return c.json({ error: DISK_FULL_MESSAGE }, 507);
        return c.json({ error: errorMessage(e), exists: taken || undefined }, 409);
      }
    });

    app.post("/api/files/mkdir", async (c) => {
      const gate = requireRoute(c, "POST /api/files/mkdir");
      if (!gate.ok) return gate.res;
      let body: { path?: unknown };
      try {
        body = (await readJson(c.req.raw, c.env?.bodyArriving)) as { path?: unknown };
      } catch {
        return c.json({ error: "invalid JSON" }, 400);
      }
      const clean = typeof body?.path === "string" ? normalizeRelativePosixPath(body.path) : null;
      if (!clean) return c.json({ error: "invalid folder path" }, 400);
      const abs = resolveSafeLocalPath(this.hubSync.getCloudFolderPath(), clean);
      if (!abs) return c.json({ error: "invalid folder path" }, 400);
      try {
        this.hubSync.requireCloudFolder();
        mkdirSync(abs, { recursive: true });
      } catch (e) {
        if (isDiskFullError(e)) return c.json({ error: DISK_FULL_MESSAGE }, 507);
        return c.json({ error: errorMessage(e) }, 409);
      }
      return c.json({ ok: true, path: clean }, 201);
    });

    app.delete("/api/files/entry", (c) => {
      const gate = requireRoute(c, "DELETE /api/files/entry");
      if (!gate.ok) return gate.res;
      const rawPath = c.req.query("path");
      const clean = rawPath ? normalizeRelativePosixPath(rawPath) : null;
      if (!clean) return c.json({ error: "invalid path" }, 400);
      try {
        this.hubSync.deleteCloudEntry(clean);
      } catch (e) {
        return c.json({ error: errorMessage(e) }, 409);
      }
      void this.hubSync.syncNow().catch(() => undefined);
      return c.json({ ok: true, path: clean });
    });

    const clipAuth = (
      c: Context<Env>,
      id: string,
      route: DeclaredRouteKey,
    ): { ok: true; authQuery?: { param: "share" | "token"; value: string } } | { ok: false; res: Response } => {
      const share = c.req.query("share");
      if (share && this.clips.verifyShareSecret(id, share)) {
        return { ok: true, authQuery: { param: "share", value: share } };
      }
      const gate = requireRoute(c, route, { allowQueryToken: true });
      if (!gate.ok) return { ok: false, res: gate.res };
      const qToken = c.req.query("token");
      return { ok: true, ...(qToken ? { authQuery: { param: "token", value: qToken } } : {}) };
    };

    app.get("/clips/:id", (c) => {
      const id = c.req.param("id");
      const auth = clipAuth(c, id, "GET /clips/:id");
      if (!auth.ok) return auth.res;
      try {
        return this.clips.renderWatchPage(id, auth.authQuery);
      } catch {
        return c.text("Clip not found", 404);
      }
    });

    app.get("/clips/:id/video", (c) => {
      const id = c.req.param("id");
      const auth = clipAuth(c, id, "GET /clips/:id/video");
      if (!auth.ok) return auth.res;
      try {
        return this.clips.serveVideo(id, c.req.header("range") ?? null);
      } catch {
        return c.text("Clip video not found", 404);
      }
    });

    app.get("/clips/:id/thumb", (c) => {
      const id = c.req.param("id");
      const auth = clipAuth(c, id, "GET /clips/:id/thumb");
      if (!auth.ok) return auth.res;
      try {
        const p = this.clips.thumbFilePath(id);
        if (!p) return c.text("Thumbnail not found", 404);
        return new Response(Bun.file(p), {
          status: 200,
          headers: { "content-type": "image/png", "cache-control": "private, max-age=3600" },
        });
      } catch {
        return c.text("Thumbnail not found", 404);
      }
    });

    /* --------------------------- MCP OAuth callback ------------------------- */
    // The user's browser lands here after signing in, without the owner bearer token: the
    // one-time, 256-bit `state` from `mcp.oauth.start` is what authorizes the exchange.
    app.get(MCP_OAUTH_CALLBACK_PATH, async (c) => {
      const result = await this.mcpOAuth.handleCallback(new URL(c.req.url).searchParams);
      if (result.ok) this.logger.info("MCP OAuth callback succeeded", { serverId: result.serverId });
      else this.logger.warn("MCP OAuth callback failed", { serverId: result.serverId, error: result.error });
      return c.body(oauthCallbackPage(result), result.ok ? 200 : 400, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-content-type-options": "nosniff",
      });
    });

    /* ---------------------------- Helm's interface --------------------------- */
    // Static files only: the page signs in like any other client.
    app.get("/app", (c) => cfg.webDir ? c.redirect("/app/") : c.text("Not found", 404));
    app.get("/app/*", (c) => webFile(cfg.webDir, new URL(c.req.url).pathname.slice("/app/".length)));

    /* ------------------------------ the Helm app ----------------------------- */
    app.get("/api/desktop/status", (c) => {
      const gate = requireRoute(c, "GET /api/desktop/status");
      if (!gate.ok) return gate.res;
      return c.json(this.appLink.status());
    });
    // Stricter than the owner check, which lets in any page on this computer: only a page this helmd served itself, from
    // this computer, with the key the app gave the browser (checked by the app).
    app.post("/api/desktop/call", async (c) => {
      const gate = requireRoute(c, "POST /api/desktop/call");
      if (!gate.ok) return gate.res;
      const host = c.req.header("host") ?? null;
      if (!isLoopbackAddress(c.env?.ip) || !isLoopbackHost(host) || !isOwnPage(c.req.header("origin") ?? null, host)) return c.json({ error: "Only a Helm page can do this." }, 403);
      const body = await c.req.json().catch(() => undefined) as { method?: unknown; params?: unknown } | undefined;
      try {
        return c.json({ result: await this.appLink.call(body?.method, body?.params, c.req.header(APP_KEY_HEADER) ?? "") });
      } catch (error) {
        return c.json({ error: errorMessage(error) }, error instanceof AppLinkError ? error.status : 500);
      }
    });
    app.post("/api/desktop/shown", async (c) => {
      const gate = requireRoute(c, "POST /api/desktop/shown");
      if (!gate.ok) return gate.res;
      const body = await c.req.json().catch(() => undefined) as { requestId?: unknown } | undefined;
      return c.json({ ok: this.appLink.shown(body?.requestId) });
    });

    /* --------------------------------- RPC -------------------------------- */
    app.post("/api/rpc", async (c) => {
      const gate = requireRoute(c, "POST /api/rpc");
      if (!gate.ok) return gate.res;
      const { auth } = gate;
      let body: unknown;
      try {
        body = await readJson(c.req.raw, c.env?.bodyArriving);
      } catch {
        return c.json({ id: "", ok: false, error: { code: "bad_request", message: "invalid JSON" } }, 400);
      }
      const call = body as { method?: unknown; params?: { name?: unknown } } | null;
      // Helm's plugin sends it, and is no web page. Another page on this computer could plant somebody else's account.
      if (call?.method === "slack.session.sync" && c.req.header("origin")) {
        return c.json({ id: "", ok: false, error: { code: "forbidden", message: "Not from a web page." } }, 403);
      }
      if (
        (call?.method === "tools.call" && call.params?.name === "helm_request_secret")
        || call?.method === "dictation.transcribe"
        || call?.method === "dictation.retry"
        || call?.method === "dictation.finalize"
        || call?.method === "clips.transcribe"
        || call?.method === "clips.summarize"
        || call?.method === "clips.publishToHub"
        || call?.method === "debug.publishChat"
      ) {
        c.env?.allowSecretWait?.();
      }
      const clientId = ClientId.safeParse(c.req.header("x-helm-client-id"));
      const reqId = (body as { id?: unknown } | null)?.id;
      if (auth.authSource === "owner_token" && typeof reqId === "string" && reqId.startsWith("mobile-")) {
        this.pairingStore.recordLegacyFullAccessPhone({
          name: c.req.header("x-helm-device-name")?.trim() || undefined,
          clientId: clientId.success ? clientId.data : undefined,
        });
      }
      const response = await handleRpc(this, body, {
        actorId: "owner",
        actorType: "owner",
        actorName: "Owner",
        updateClientId: clientId.success ? clientId.data : undefined,
        signal: gate.signal,
        requestController: gate.controller,
        local: isLoopbackAddress(c.env?.ip) && isLoopbackHost(c.req.header("host") ?? null),
        callerKind: auth.callerKind,
        deviceId: auth.device?.id,
      });
      const status = response.id ? 200 : 400;
      if (!isCompressible(call?.method) || isLocalCaller(c.req.raw.headers, c.env?.ip, this.tailscaleIp)) return c.json(response, status);
      return gzipJson(response, status, c.req.header("accept-encoding") ?? null);
    });

    /* ------------------------------ Chat debug ----------------------------- */
    // `curl -H "authorization: Bearer $TOKEN" "$HELMD/v1/debug/chat?ref=helm://chat/thread/<id>&format=md"`
    app.get("/v1/debug/chat", (c) => {
      const gate = requireRoute(c, "GET /v1/debug/chat");
      if (!gate.ok) return gate.res;
      const ref = c.req.query("ref")?.trim();
      const format = (c.req.query("format") ?? "json").toLowerCase();
      if (!ref) return c.json({ error: "ref is required (helm://chat/... link, thread id, run id, or Studio App id)" }, 400);
      if (!["json", "md", "markdown"].includes(format)) return c.json({ error: "format must be json or md" }, 400);
      try {
        const result = inspectChat(this, ref);
        const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
        if (format === "json") return c.json(result, 200, headers);
        return c.body(result.markdown, 200, { ...headers, "content-type": "text/markdown; charset=utf-8" });
      } catch (e) {
        const code = (e as { code?: string })?.code;
        return c.json({ error: errorMessage(e) }, code === "not_found" ? 404 : code === "bad_request" ? 400 : 500);
      }
    });

    /* --------------------------------- MCP -------------------------------- */
    app.all("/mcp", async (c) => {
      const gate = requireRoute(c, "ALL /mcp");
      if (gate.ok) {
        return this.mcpServer.handle(c.req.raw, c.env?.allowSecretWait);
      }
      // After a main-key rotation, the old key works ONLY for turns that were ALREADY `running` in a local
      // CLI process started by Helm at rotation time, for at most 2 hours and ending with that process,
      // strictly scoped to that turn's own thread and task (everything else: 401).
      if (gate.res.status === 401) {
        this.pruneRetiredMcpGraces();
        const bearer = bearerOf(c.req.raw);
        const threadId = c.req.header("x-helm-thread")?.trim();
        const loopback = isLoopbackAddress(c.env?.ip);
        const ownHost = isOwnHelmdHost(c.req.header("host") ?? null, this.ownPorts());
        const hasOrigin = Boolean(c.req.header("origin"));
        const hasFetchSite = Boolean(c.req.header("sec-fetch-site"));
        if (loopback && ownHost && !hasOrigin && !hasFetchSite && bearer && threadId) {
          const grace = this.retiredMcpGraces.find((g) => safeEqual(g.oldToken, bearer));
          const runPids = grace?.runsByThread.get(threadId);
          const runId = runPids ? runPids.keys().next().value : undefined;
          if (runId) {
            const run = this.core.runs.get(runId);
            const thread = this.core.getThread(threadId);
            const taskId = run?.taskId ?? thread?.taskId ?? undefined;
            return this.mcpServer.handle(c.req.raw, c.env?.allowSecretWait, {
              retiredTurn: { threadId, runId, ...(taskId ? { taskId } : {}) },
            });
          }
        }
      }
      return gate.res;
    });

    /* ------------------------------ Android ------------------------------- */
    const deviceAuth = (c: Context<Env>, route: DeclaredRouteKey): { ok: true } | { ok: false; res: Response } => {
      const gate = requireRoute(c, route, { requireBearer: true });
      if (!gate.ok) return { ok: false, res: gate.res };
      if ((c.req.header("x-helm-scope") ?? "owner") !== "owner") return { ok: false, res: unauthorized(c) };
      if (gate.auth.authSource === "owner_token") {
        this.pairingStore.recordLegacyFullAccessPhone({
          name: c.req.header("x-helm-device-name")?.trim() || undefined,
        });
      }
      return { ok: true };
    };
    app.post("/api/events/android", async (c) => {
      const gate = deviceAuth(c, "POST /api/events/android");
      if (!gate.ok) return gate.res;
      let event: AndroidControlEvent;
      try {
        event = AndroidControlEvent.parse(await c.req.json());
      } catch (e) {
        return c.json({ error: `invalid AndroidControlEvent: ${errorMessage(e)}` }, 400);
      }
      const idem = c.req.header("idempotency-key");
      if (event.type === "command_result" || event.type === "accessibility_snapshot") {
        const known = this.android.report(event);
        if (!known) return c.json({ ok: false, error: "unknown or expired command" }, 409);
        return c.json({ ok: true, commandId: event.commandId, record: this.android.get(event.commandId) });
      }
      const connector = this.core.events.getConnectorByKind("android", "Android");
      if (!connector?.enabled) return c.json({ ok: false, error: "Android event connector is disabled" }, 403);
      // The phone is the owner's. What it heard was written by an app or by whoever sent it.
      const [about, name, at, key, body] = event.type === "notification_received"
        ? [event.packageName, event.appName, event.postedAt, `${event.notificationKey}@${event.postedAt}`, [event.title, event.text].filter(Boolean).join(" — ")]
        : [event.from, event.from, event.receivedAt, `${event.from}@${event.receivedAt}`, event.body];
      const kind = event.type === "notification_received" ? "notification" : "sms";
      const runIds = this.triggerEvents.offer({
        key: `android:${idem ?? key}`, topic: `android.${kind}`, about, at,
        author: { type: "team_member", id: about, name }, text: `[android ${kind} ${about}] ${body}`,
      });
      return c.json({ ok: true, runIds }, 202);
    });
    app.get("/api/events/android/commands", (c) => {
      const gate = deviceAuth(c, "GET /api/events/android/commands");
      if (!gate.ok) return gate.res;
      const command = this.android.pickup();
      if (!command) return c.body(null, 204);
      return c.json(command);
    });

    /* -------------------------------- Mesh -------------------------------- */
    const signedJson = (c: Context<Env>, body: unknown, status = 200) => {
      const text = JSON.stringify(body);
      return c.body(text, status as 200, { "content-type": "application/json", [SIGNATURE_HEADER]: signBody(cfg.meshToken, text) });
    };
    const meshBody = async (c: Context<Env>): Promise<{ ok: true; body: unknown } | { ok: false; res: Response }> => {
      if (!authenticateMesh(c.req.raw, cfg)) return { ok: false, res: unauthorized(c) };
      const text = await c.req.text();
      if (!verifyBody(cfg.meshToken, text, c.req.header(SIGNATURE_HEADER) ?? null)) return { ok: false, res: c.json({ error: "invalid mesh signature" }, 401) };
      try {
        return { ok: true, body: JSON.parse(text) };
      } catch {
        return { ok: false, res: c.json({ error: "invalid json" }, 400) };
      }
    };
    app.get("/api/mesh/update-status", async (c) => {
      if (!authenticateMesh(c.req.raw, cfg)) return unauthorized(c);
      try {
        const raw = c.req.query("via");
        const via = raw ? UpdateRelayPath.parse(JSON.parse(raw)) : [];
        const status = via.length ? await this.updates.statusVia(via) : await this.updates.localStatus();
        return signedJson(c, status);
      } catch (error) {
        return signedJson(c, { error: errorMessage(error) }, 400);
      }
    });
    app.post("/api/mesh/update", async (c) => {
      const request = await meshBody(c);
      if (!request.ok) return request.res;
      const parsed = PeerUpdateRequest.safeParse(request.body);
      if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
      try {
        const result = parsed.data.via?.length
          ? await this.updates.updateVia(parsed.data)
          : await this.updates.accept(parsed.data);
        return signedJson(c, { accepted: true, ...result }, 202);
      } catch (error) {
        return signedJson(c, { accepted: false, error: errorMessage(error) }, 409);
      }
    });
    app.get("/api/mesh/ops", async (c) => {
      if (!authenticateMesh(c.req.raw, cfg)) return unauthorized(c);
      let cursor: Record<string, number> = {};
      const raw = c.req.query("cursors");
      if (raw) {
        try {
          cursor = JSON.parse(raw) as Record<string, number>;
        } catch {
          return c.json({ error: "cursors must be JSON {podId: seq}" }, 400);
        }
      }
      // `remaining` / `totalAvailable` in the reply let pullers page and show progress.
      const limit = Math.max(1, Math.min(Number(c.req.query("limit") ?? 2000) || 2000, 10_000));
      return compressReply(c.req.raw, signedJson(c, this.mesh.exportOps(cursor, limit, c.req.query("pod"))));
    });
    app.post("/api/mesh/ops", async (c) => {
      const r = await meshBody(c);
      if (!r.ok) return r.res;
      const ops = (r.body as { ops?: unknown[] }).ops;
      if (!Array.isArray(ops)) return c.json({ error: "ops[] required" }, 400);
      try {
        return signedJson(c, this.mesh.importOps(ops));
      } catch (e) {
        return c.json({ error: errorMessage(e) }, 400);
      }
    });
    app.post("/api/mesh/heartbeat", async (c) => {
      const r = await meshBody(c);
      if (!r.ok) return r.res;
      const parsed = HeartbeatBody.safeParse(r.body);
      if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
      return signedJson(c, this.mesh.acceptHeartbeat(parsed.data, "heartbeat", { remoteIp: c.env?.ip }));
    });
    app.post(MESH_SECRETS_PATH, async (c) => {
      const r = await meshBody(c);
      if (!r.ok) return r.res;
      try {
        // Values only ever travel AES-256-GCM encrypted under the mesh token; never logged.
        const { encrypted } = handleMeshSecrets(this.secrets, cfg.meshToken, r.body);
        return signedJson(c, { encrypted });
      } catch {
        return c.json({ error: "invalid secrets payload" }, 400);
      }
    });
    app.post("/api/mesh/browser/action", async (c) => {
      const r = await meshBody(c);
      if (!r.ok) return r.res;
      const parsed = BrowserRouteRequest.safeParse(r.body);
      if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
      try {
        const result = await this.browser.route({ ...parsed.data, noForward: true });
        return signedJson(c, result);
      } catch (e) {
        return c.json({ error: errorMessage(e), ...(e instanceof BrowserError && { code: e.code }) }, 503);
      }
    });

    app.post(MESH_MCP_PROXY_PATH, async (c) => {
      const r = await meshBody(c);
      if (!r.ok) return r.res;
      try {
        const result = await handleMeshMcpProxy(r.body, { ownPorts: this.listeners.map((l) => l.port), fetchImpl: this.opts.fetch, logger: this.logger });
        return signedJson(c, result);
      } catch (e) {
        return c.json({ error: errorMessage(e) }, e instanceof MeshMcpProxyRejected ? 400 : 502);
      }
    });

    app.notFound((c) => c.json({ error: "not found" }, 404));
    app.onError((e, c) => {
      this.logger.error("request failed", { path: c.req.path, error: errorMessage(e) });
      try { this.opts.reportError?.(e, { method: c.req.method, path: c.req.path }); } catch { /* reporting must never fail a request */ }
      return c.json({ error: "internal error" }, 500);
    });
    return app;
  }
}

export async function createHelmDaemon(opts: HelmDaemonOptions = {}): Promise<HelmDaemon> {
  const d = new HelmDaemon(opts);
  return d.start();
}

/** Minimal static page shown in the browser after an MCP OAuth redirect (no scripts). */
export function oauthCallbackPage(result: { ok: boolean; serverName?: string; error?: string }): string {
  const name = escapeHtml(result.serverName ?? "the MCP server");
  const title = result.ok ? `Signed in to ${name}` : "Sign-in failed";
  const body = result.ok
    ? `<p>Helm can now use ${name} on your behalf. You can close this tab and return to Helm.</p>`
    : `<p>${name === "the MCP server" ? "" : `${name}: `}${escapeHtml(result.error ?? "Unknown error")}</p><p>Return to Helm and try signing in again.</p>`;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title} · Helm</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#0f1115;color:#e6e8ee}main{max-width:440px;padding:32px;border:1px solid #2a2f3a;border-radius:12px;background:#161a22}h1{font-size:18px;margin:0 0 8px;color:${result.ok ? "#4ade80" : "#f87171"}}p{margin:8px 0;color:#b6bcc8}</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`;
}
