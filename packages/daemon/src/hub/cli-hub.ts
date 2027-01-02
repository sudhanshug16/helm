import { Database } from "bun:sqlite";
import { timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { resolveHomeDir as resolveEnvHomeDir } from "../util/home-dir";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import {
  HUB_API_KEY_PROVIDER_TYPES, HUB_POOLED_PROVIDER_NAMES, HUB_SETTING_KEY, HubAccountAccessSchema, HubAccountKindSchema, HubInviteAcceptedSchema, HubInviteForPodSchema, HubInviteSchema, isPooledProviderType, parseHubJoinLink, requestHubJoin, setupCommandsFromItems,
  type HubAccountKind, type HubInvite, type HubInviteForPod, type HubJoinLink, type HubProviderAccess,
} from "@helm/protocol";
import { HELMD_VERSION, httpUrl, localConnectHost, resolveConfig, writePrivateJson } from "../config";
import { SecretStore } from "../secrets";
import {
  detectInstalledTools,
  formatShellProfilePath,
  maskSecret,
  normalizeHubUrl,
  normalizeToolName,
  readToolKeys,
  replaceToolKeys,
  setupTool,
  unsetupTool,
  type CodingTool,
  type HubProviderType,
  type ToolSetupResult,
} from "./tool-config";

async function fetchSetupCommands(
  hubUrl: string,
  userKey: string,
  fetchImpl: typeof fetch,
): Promise<{ name: string; command: string }[]> {
  try {
    const res = await hubRequest<{
      items?: { kind?: unknown; id?: unknown; label?: unknown; data?: unknown }[];
      doc?: { items?: { kind?: unknown; id?: unknown; label?: unknown; data?: unknown }[] };
    }>(
      hubUrl,
      "/api/setup",
      { key: userKey, fetchImpl },
    );
    const items = res.data?.items ?? res.data?.doc?.items ?? [];
    return setupCommandsFromItems(items);
  } catch {
    return [];
  }
}

/* ----------------------------- CLI Dispatch ----------------------------- */

const DAEMON_FLAGS = new Set(["--port", "--host", "--db", "--data-dir", "--peers", "--no-mdns", "--print-token"]);

export type CliCommand =
  | { kind: "daemon"; args: string[] }
  | { kind: "hub"; args: string[] }
  | { kind: "join"; args: string[] }
  | { kind: "update"; args: string[] }
  | { kind: "version" }
  | { kind: "help"; topic: "helm" | "daemon" }
  | { kind: "unknown"; arg: string };

function baseNameNoExe(raw: string): string {
  const leaf = raw.split(/[/\\]/).pop() ?? "";
  return leaf.toLowerCase().replace(/\.exe$/, "");
}

/**
 * True when invoked via `helmd` (Desktop sidecar, systemd/launchd, `smoke-helmd.sh`, or direct `helmd` binary).
 * Checks `argv0` before `argv[1]` because compiled Bun binaries symlinked as `helm -> helmd`
 * still report `/$bunfs/root/helmd` in `argv[1]` while `argv0` carries `.../helm`.
 */
export function isInvokedAsHelmd(argv: string[] = process.argv, argv0: string = process.argv0 ?? ""): boolean {
  const base0 = argv0 ? baseNameNoExe(argv0) : "";
  if (base0 === "helmd") return true;
  if (base0 === "helm") return false;
  const base1 = argv[1] ? baseNameNoExe(argv[1]) : "";
  if (base1.includes("helmd")) return true;
  const baseArg0 = argv[0] ? baseNameNoExe(argv[0]) : "";
  if (baseArg0 === "helmd") return true;
  return false;
}

export function hasDaemonFlag(args: string[]): boolean {
  return args.some((a) => {
    if (DAEMON_FLAGS.has(a)) return true;
    const eq = a.indexOf("=");
    return eq > 0 && DAEMON_FLAGS.has(a.slice(0, eq));
  });
}

export function resolveCliCommand(args: string[], invokedAsHelmd: boolean): CliCommand {
  const first = args[0];
  if (first === "hub") return { kind: "hub", args: args.slice(1) };
  if (first === "join") return { kind: "join", args: args.slice(1) };
  if (first === "update" || first === "upgrade") return { kind: "update", args: args.slice(1) };
  if (first === "d" || first === "daemon") {
    const rest = args.slice(1);
    if (rest.includes("--help") || rest.includes("-h")) return { kind: "help", topic: "daemon" };
    if (rest.includes("--version") || rest.includes("-v")) return { kind: "version" };
    return { kind: "daemon", args: rest };
  }
  if (first === "--version" || first === "-v") return { kind: "version" };
  if (first === "--help" || first === "-h" || first === "help") {
    return { kind: "help", topic: invokedAsHelmd ? "daemon" : "helm" };
  }
  if (!first) {
    return invokedAsHelmd ? { kind: "daemon", args: [] } : { kind: "help", topic: "helm" };
  }
  if (invokedAsHelmd) {
    if (args.includes("--help") || args.includes("-h")) return { kind: "help", topic: "daemon" };
    if (args.includes("--version") || args.includes("-v")) return { kind: "version" };
    return { kind: "daemon", args };
  }
  if (hasDaemonFlag(args)) {
    if (args.includes("--help") || args.includes("-h")) return { kind: "help", topic: "daemon" };
    if (args.includes("--version") || args.includes("-v")) return { kind: "version" };
    return { kind: "daemon", args };
  }
  return { kind: "unknown", arg: first };
}

export const HELM_HELP = `helm ${HELMD_VERSION} — Helm CLI & local-first daemon

Usage:
  helm d [daemon flags]                 Start the Helm daemon (alias: helm daemon, helmd)
  helm hub <subcommand> [options]       Connect to Helm Hub, manage providers/OAuth & local CLIs
  helm join <helm-pair:...|url>         Pair this computer using a one-time pairing code
  helm update [options]                 Update helm / helmd from GitHub Releases (--check, --version)

Hub subcommands:
  helm hub login '<invite link>'        Join a Hub with the link you were sent
  helm hub login --url <url> --key <key> [--admin-key <key>]
  helm hub status                       Show Hub identity, 5h/weekly spend, providers & local CLIs
  helm hub providers [--stats]          List Hub providers (/p/claude, /p/codex, /p/antigravity, /p/<slug>)
  helm hub provider add <type> [slug]   Ensure a pooled provider (claude|codex|antigravity) or add openai_compatible <slug>
  helm hub auth <provider> [--label]    Connect an OAuth subscription account via browser loopback
  helm hub add-key <claude|codex>       Add a company API key to Claude or Codex
  helm hub setup [tool|all]             Configure claude, codex, antigravity (agy), or openai
  helm hub unsetup [tool|all]           Restore local coding CLI configs cleanly

Options:
  -h, --help                            Show this help (use 'helm d --help' for daemon options)
  -v, --version                         Print Helm version
`;

export const DAEMON_HELP = `helmd ${HELMD_VERSION} — Helm's local-first daemon

Usage: helm d [--port N] [--host H] [--db PATH] [--data-dir DIR] [--peers URL,URL] [--print-token] [--version]
       helmd [--port N] [--host H] [--db PATH] [--data-dir DIR] [--peers URL,URL] [--print-token] [--version]
       helm join <helm-pair:...|http://host:4242> [--token MESH_TOKEN]   pair using a one-time pairing code
       helm update [--check] [--version vX.Y.Z] [--force]                self-update helm / helmd binary

Environment:
  HELM_PORT (4242)  HELM_DATA_DIR (~/.helm)  HELM_DB_PATH (<data>/helm.db)
  HELM_HOST (auto: 127.0.0.1 plus the Tailscale IPv4 when Tailscale is up; any other value binds only that address)
  HELM_TOKEN / HELM_CHROME_TOKEN / HELM_MESH_TOKEN (auto-generated, stored in <data>/credentials.json)
  HELM_PEERS (comma-separated peer URLs)  HELM_TAILSCALE (1)  HELM_ADVERTISE_URL  HELM_POD_NAME
  HELM_UPDATE_REPO (sudhanshug16/helm)  HELM_UPDATE_CHECK_MS (900000; 0 disables scheduled checks)
  HELM_GITHUB_TOKEN / GITHUB_TOKEN / GH_TOKEN (optional GitHub Releases authentication)
  SLACK_BOT_TOKEN SLACK_APP_TOKEN HELM_SLACK_OWNER_ID  HELM_GITHUB_REVIEWER_LOGIN
  ANTHROPIC_API_KEY / OPENAI_API_KEY / GEMINI_API_KEY / OPENROUTER_API_KEY (referenced by role modelConfig)
  HELM_SENTRY_DSN / SENTRY_DSN (optional crash & error reporting; scrubbed, rate-limited)  HELM_TELEMETRY=0 (opt out)
`;

export const HUB_HELP = `helm hub — Connect to Helm Hub, manage providers/OAuth & local coding CLIs

Usage:
  helm hub login '<invite link>' [--yes] [--no-daemon-sync]
  helm hub login --url <url> --key <key> [--admin-key <key>] [--yes] [--no-daemon-sync]
  helm hub status
  helm hub providers [--stats]
  helm hub provider add <claude|codex|antigravity>
  helm hub provider add openai_compatible <slug> --base-url <url> [--name <name>] [--api-key <key>] [--models m1,m2]
  helm hub auth <claude|codex|antigravity> [--label <label>] [--variant consumer|unified] [--no-browser]
  helm hub add-key <claude|codex> [--label <label>]
                        Asks for an Anthropic or OpenAI API key (or reads it from a pipe)
  helm hub provider first <claude|codex> <subscription|api_key>
                        Which accounts of Claude or Codex are used first
  helm hub user accounts <email> <any|subscription|api_key>
                        Which accounts a user's requests may use
  helm hub setup [claude|codex|antigravity|openai|all]
                 [--provider <slug>] [--no-shell] [--dry-run]
  helm hub unsetup [claude|codex|antigravity|openai|all] [--dry-run]

Environment:
  HELM_HUB_URL       Override stored Hub URL (a saved key is only sent to the Hub it was saved for)
  HELM_HUB_API_KEY   Override stored Hub API key (hk_... or hka_...)
  HELM_HUB_ADMIN_KEY Override stored Hub admin key (hka_...)
`;

/* ----------------------------- Types ----------------------------- */

export interface HubCliCredentials {
  url: string;
  apiKey?: string;
  adminKey?: string;
  /** Whose key `apiKey` is, so that helmd does not take it over when it holds the chats of someone else. */
  account?: { hubId: string; email: string };
  /** The commands of the company's template that the person agreed to, for the helmd that takes `apiKey` over when it starts. */
  agreed?: string[];
  updatedAt: string;
}

export interface HubCliDeps {
  homeDir?: string;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  platform?: NodeJS.Platform;
  which?: (cmd: string) => string | null;
  openBrowser?: (url: string) => Promise<boolean> | boolean;
  promptLine?: (prompt: string) => Promise<string>;
  /** Asks without showing what is typed. */
  promptSecret?: (prompt: string) => Promise<string>;
  oauthTimeoutMs?: number;
  /** Override local daemon URL for testing daemon sync / fallback; pass null to disable local daemon access. */
  daemonUrl?: string | null;
  daemonToken?: string;
  now?: () => Date;
}

interface BudgetWindow {
  spentUsd: number;
  limitUsd: number | null;
  remainingUsd: number | null;
  utilizationPercent?: number | null;
  resetAt: string | null;
}

interface HubMeResponse {
  hubId?: string;
  user?: {
    id?: string;
    userId?: string;
    email?: string;
    name?: string;
    role?: string;
    allowedProviders?: string[];
    limit5hUsd?: number | null;
    limitWeeklyUsd?: number | null;
    limitMonthlyUsd?: number | null;
    monthlyTokenLimit?: number | null;
  };
  id?: string;
  userId?: string;
  email?: string;
  name?: string;
  role?: string;
  allowedProviders?: string[];
  limit5hUsd?: number | null;
  limitWeeklyUsd?: number | null;
  monthlyTokenLimit?: number | null;
  limits?: {
    window5h?: BudgetWindow;
    windowWeekly?: BudgetWindow;
    windowMonthlyUsd?: BudgetWindow;
  };
  budget?: {
    window5h?: BudgetWindow;
    windowWeekly?: BudgetWindow;
    windowMonthlyUsd?: BudgetWindow;
  };
}

interface HubSessionResponse {
  role?: string;
  authKind?: string;
  user?: { id?: string; email?: string; name?: string; role?: string } | null;
}

interface HubProviderItem {
  id: string;
  slug: string;
  name: string;
  type: HubProviderType;
  enabled: boolean;
  /** Whether this person can use it now. */
  access?: HubProviderAccess;
  endpointUrl?: string;
  protocol?: string;
  models?: string[];
  configSummary?: {
    baseUrl?: string;
    hasApiKey?: boolean;
    models?: string[];
    clientVariant?: string;
    oauthClientId?: string;
    hasOAuthClientSecret?: boolean;
  };
  accountCount?: number;
  activeAccountCount?: number;
}

interface QuotaWindow {
  name: string;
  label?: string;
  usedPercent?: number;
  remainingPercent?: number;
  resetAt?: string;
  windowSeconds?: number;
  status?: string;
}

interface QuotaSnapshot {
  planType?: string;
  status?: string;
  windows?: QuotaWindow[];
  credits?: { hasCredits?: boolean; unlimited?: boolean; balance?: string | number };
  extraUsage?: { enabled?: boolean; monthlyLimit?: number; usedCredits?: number; utilization?: number };
  fetchedAt?: string;
  source?: string;
  error?: string;
}

interface HubProviderStatsItem {
  providerId: string;
  slug: string;
  name: string;
  type: HubProviderType;
  enabled: boolean;
  accounts: Array<{
    id: string;
    kind?: HubAccountKind;
    label?: string;
    email?: string | null;
    planType?: string | null;
    disabled?: boolean;
    quota?: QuotaSnapshot | null;
    quotaUpdatedAt?: string | null;
    lastError?: string | null;
  }>;
}

interface OAuthStartResponse {
  sessionId: string;
  state: string;
  authorizeUrl: string;
  redirectUri: string;
  callbackPort: number;
  callbackPath: string;
  providerType: string;
}

interface OAuthCompleteResponse {
  account?: {
    id?: string;
    label?: string;
    email?: string | null;
    planType?: string | null;
    accountId?: string | null;
    projectId?: string | null;
  };
}

const VALID_PROVIDER_TYPES = new Set<HubProviderType>(["claude", "codex", "antigravity", "openai_compatible"]);
const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/* ----------------------------- Credentials ----------------------------- */

function resolveHomeDir(deps: HubCliDeps): string {
  return deps.homeDir ?? resolveEnvHomeDir(deps.env);
}

function resolveDataDir(deps: HubCliDeps): string {
  return deps.dataDir ?? deps.env?.HELM_DATA_DIR ?? join(resolveHomeDir(deps), ".helm");
}

function resolveEnv(deps: HubCliDeps): Record<string, string | undefined> {
  return deps.env ?? process.env;
}

export function hubCliCredentialsPath(deps: HubCliDeps = {}): string {
  return join(resolveDataDir(deps), "hub-cli.json");
}

export function readStoredHubCliCredentials(deps: HubCliDeps = {}): HubCliCredentials | null {
  const file = hubCliCredentialsPath(deps);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<HubCliCredentials> | null;
    if (!raw || typeof raw !== "object" || typeof raw.url !== "string" || !raw.url.trim()) return null;
    return {
      url: normalizeHubUrl(raw.url),
      ...(typeof raw.apiKey === "string" && raw.apiKey.trim() ? { apiKey: raw.apiKey.trim() } : {}),
      ...(typeof raw.adminKey === "string" && raw.adminKey.trim() ? { adminKey: raw.adminKey.trim() } : {}),
      ...(raw.account ? { account: raw.account } : {}),
      ...(Array.isArray(raw.agreed) ? { agreed: raw.agreed } : {}),
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    };
  } catch {
    return null;
  }
}

export function saveHubCliCredentials(creds: HubCliCredentials, deps: HubCliDeps = {}): string {
  const file = hubCliCredentialsPath(deps);
  writePrivateJson(file, {
    url: normalizeHubUrl(creds.url),
    ...(creds.apiKey ? { apiKey: creds.apiKey } : {}),
    ...(creds.adminKey ? { adminKey: creds.adminKey } : {}),
    ...(creds.account ? { account: creds.account } : {}),
    ...(creds.agreed ? { agreed: creds.agreed } : {}),
    updatedAt: creds.updatedAt,
  });
  return file;
}

async function readLocalDaemonHubFallback(deps: HubCliDeps): Promise<{ url?: string; apiKey?: string }> {
  const dataDir = resolveDataDir(deps);
  const env = resolveEnv(deps);
  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  let url: string | undefined;
  let apiKeyRef: string | undefined;

  // 1. Try local running helmd RPC if credentials.json or explicit daemonUrl exists.
  const credsFile = join(dataDir, "credentials.json");
  if (deps.daemonUrl !== null && (deps.daemonUrl || existsSync(credsFile) || env.HELM_TOKEN)) {
    try {
      let baseUrl = deps.daemonUrl;
      let token = deps.daemonToken ?? env.HELM_TOKEN;
      if (!baseUrl || !token) {
        const cfg = resolveConfig({ dataDir }, env);
        baseUrl = baseUrl ?? httpUrl(localConnectHost(cfg.host), cfg.port);
        token = token ?? cfg.ownerToken;
      }
      const res = await doFetch(`${baseUrl}/api/rpc`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ id: `cli-hub-status-${Date.now()}`, method: "hub.status", params: {} }),
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const body = (await res.json().catch(() => undefined)) as
          | { ok?: boolean; result?: { url?: string; config?: { url?: string; apiKeyRef?: string } } }
          | undefined;
        if (body?.ok && body.result) {
          url = body.result.config?.url || body.result.url || undefined;
          apiKeyRef = body.result.config?.apiKeyRef || undefined;
        }
      }
    } catch {
      // daemon not running or unreachable; try offline DB next
    }
  }

  // 2. Fallback to local helm.db settings table (read-only) if daemon was not running.
  if (!url) {
    const dbPath = env.HELM_DB_PATH ?? join(dataDir, "helm.db");
    if (existsSync(dbPath)) {
      let db: Database | undefined;
      try {
        db = new Database(dbPath, { readonly: true });
        const row = db.query("SELECT value_json FROM settings WHERE key = ?").get(HUB_SETTING_KEY) as { value_json?: string } | null;
        if (row?.value_json) {
          const parsed = JSON.parse(row.value_json) as { url?: string; apiKeyRef?: string };
          if (typeof parsed.url === "string" && parsed.url.trim()) url = normalizeHubUrl(parsed.url);
          if (typeof parsed.apiKeyRef === "string" && parsed.apiKeyRef.trim()) apiKeyRef = parsed.apiKeyRef.trim();
        }
      } catch {
        // ignore if DB does not have settings table or is unreadable
      } finally {
        db?.close();
      }
    }
  }

  let apiKey: string | undefined;
  if (url) {
    const secrets = new SecretStore(join(dataDir, "secrets.json"), env);
    try {
      apiKey = secrets.resolveRef(apiKeyRef ?? "secret:hub_api_key");
    } catch {
      apiKey = undefined;
    }
  }

  return { ...(url ? { url: normalizeHubUrl(url) } : {}), ...(apiKey ? { apiKey } : {}) };
}

export async function loadHubCliCredentials(deps: HubCliDeps = {}): Promise<HubCliCredentials | null> {
  const env = resolveEnv(deps);
  const stored = readStoredHubCliCredentials(deps);

  let url = env.HELM_HUB_URL?.trim() ? normalizeHubUrl(env.HELM_HUB_URL) : stored?.url;
  // Saved keys belong to the Hub they were saved for, not to another one named in the environment.
  let apiKey = stored?.url === url ? stored?.apiKey : undefined;
  let adminKey = stored?.url === url ? stored?.adminKey : undefined;

  const envApiKey = env.HELM_HUB_API_KEY?.trim();
  if (envApiKey) {
    if (envApiKey.startsWith("hka_")) adminKey = envApiKey;
    else apiKey = envApiKey;
  }
  const envAdminKey = env.HELM_HUB_ADMIN_KEY?.trim();
  if (envAdminKey) adminKey = envAdminKey;

  if (!url || (!apiKey && !adminKey)) {
    const fallback = await readLocalDaemonHubFallback(deps);
    if (!url && fallback.url) url = fallback.url;
    if (!apiKey && !adminKey && fallback.apiKey && fallback.url === url) {
      if (fallback.apiKey.startsWith("hka_")) adminKey = fallback.apiKey;
      else apiKey = fallback.apiKey;
    }
  }

  if (!url || (!apiKey && !adminKey)) return null;
  return {
    url,
    ...(apiKey ? { apiKey } : {}),
    ...(adminKey ? { adminKey } : {}),
    updatedAt: stored?.updatedAt ?? "",
  };
}

/* ----------------------------- HTTP Helpers ----------------------------- */

async function hubRequest<T>(
  baseUrl: string,
  path: string,
  opts: {
    method?: string;
    key: string;
    body?: unknown;
    fetchImpl: typeof fetch;
  },
): Promise<{ status: number; data: T }> {
  const url = `${normalizeHubUrl(baseUrl)}${path}`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${opts.key}`,
    accept: "application/json",
  };
  let bodyStr: string | undefined;
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json";
    bodyStr = JSON.stringify(opts.body);
  }
  let res: Response;
  try {
    res = await opts.fetchImpl(url, {
      method: opts.method ?? "GET",
      headers,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (err) {
    throw new Error(`Could not reach Helm Hub at ${url}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const text = await res.text();
  let parsed: unknown = undefined;
  if (text.trim()) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  }

  if (!res.ok) {
    const errMsg = extractHttpErrorMessage(parsed) || res.statusText || `HTTP ${res.status}`;
    throw new HubApiError(res.status, `Hub ${opts.method ?? "GET"} ${path} failed (${res.status}): ${errMsg}`);
  }
  return { status: res.status, data: parsed as T };
}

class HubApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function extractHttpErrorMessage(body: unknown): string | undefined {
  if (typeof body === "string") return body.slice(0, 200);
  if (!body || typeof body !== "object") return undefined;
  const obj = body as Record<string, unknown>;
  if (typeof obj.error === "string") return obj.error;
  if (obj.error && typeof obj.error === "object") {
    const nested = obj.error as Record<string, unknown>;
    if (typeof nested.message === "string") return nested.message;
  }
  if (typeof obj.message === "string") return obj.message;
  return undefined;
}

type DaemonAnswer = { ok?: boolean; result?: unknown; error?: { code?: string; message?: string } };

/** Calls the helmd of this computer. Undefined when there is none. Throws, with `unsure`, when one runs but gives no answer: what it did is not known then. */
async function askLocalDaemon(deps: HubCliDeps, method: string, params: Record<string, unknown>, opts: { timeoutMs: number; unsure: string }): Promise<DaemonAnswer | undefined> {
  if (deps.daemonUrl === null) return undefined;
  const dataDir = resolveDataDir(deps);
  const env = resolveEnv(deps);
  const credsFile = join(dataDir, "credentials.json");
  if (!deps.daemonUrl && !existsSync(credsFile) && !env.HELM_TOKEN) return undefined;

  const doFetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  try {
    let baseUrl = deps.daemonUrl;
    let token = deps.daemonToken ?? env.HELM_TOKEN;
    if (!baseUrl || !token) {
      const cfg = resolveConfig({ dataDir }, env);
      baseUrl = baseUrl ?? httpUrl(localConnectHost(cfg.host), cfg.port);
      token = token ?? cfg.ownerToken;
    }

    const res = await doFetch(`${baseUrl}/api/rpc`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ id: `helm-cli-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`, method, params }),
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    return (await res.json()) as DaemonAnswer;
  } catch (error) {
    const { name, code } = error as { name?: string; code?: unknown };
    if (name === "TimeoutError" || code === "ECONNRESET") throw new Error(`Helm on this computer did not answer in time. ${opts.unsure}`);
    return undefined;
  }
}

async function syncToLocalDaemon(url: string, apiKey: string, deps: HubCliDeps): Promise<"synced" | "skipped"> {
  const configured = await askLocalDaemon(deps, "hub.configure", { config: { url: normalizeHubUrl(url), enabled: true }, apiKey }, {
    timeoutMs: 45_000, // It asks the Hub before it answers.
    unsure: "It may have taken the key: see Settings, Helm Hub. This command is not logged in yet: run it again, with --no-daemon-sync to leave Helm out.",
  });
  return configured?.ok ? "synced" : "skipped";
}

/** What joining does to this computer that a person may not expect. Stops when they don't agree. */
async function agreeToJoin(invite: Pick<HubInvite, "commands" | "email" | "hubName"> & Partial<Pick<HubInviteForPod, "leaves">>, yes: boolean, deps: HubCliDeps): Promise<void> {
  const { leaves, commands, email, hubName } = invite;
  const warnings = [
    ...(leaves ? [`This computer leaves ${new URL(leaves.url).host}${leaves.email && `, where you are ${leaves.email}`}. Everything in Helm on this computer goes to ${email}.`] : []),
    ...(commands.length ? [`The template of ${hubName} sets up tools in Helm that run these commands on this computer:\n${commands.map(({ name, command }) => `  ${name}: ${command}\n`).join("")}`] : []),
  ].join("\n");
  if (!warnings) return;
  if (yes) return void (deps.stdout ?? console.log)(warnings);
  if (!deps.promptLine && !process.stdin.isTTY) throw new Error(`${warnings} Nothing was changed. Add --yes if you want this.`);
  const answer = await (deps.promptLine ?? defaultPromptLine)(`${warnings} Go on? (yes/no) `);
  if (!/^y(es)?$/i.test(answer.trim())) throw new Error("Nothing was changed.");
}

/**
 * Lets the helmd of this computer join, which checks whose chats it holds and takes what the company set up. False when
 * no helmd runs; the link is not used then.
 */
async function joinWithLocalDaemon(link: HubJoinLink, yes: boolean, deps: HubCliDeps): Promise<boolean> {
  const read = await askLocalDaemon(deps, "hub.invite", { link: link.link }, { timeoutMs: 45_000, unsure: "Nothing was changed, and the link still works: try again." });
  if (!read) return false;
  if (!read.ok) throw new Error(read.error?.message ?? "Helm on this computer did not take the link.");
  const invite = HubInviteForPodSchema.parse(read.result);
  await agreeToJoin(invite, yes, deps);
  const joined = await askLocalDaemon(deps, "hub.join", { link: link.link, agreed: invite.commands.map(({ command }) => command) }, {
    timeoutMs: 120_000, unsure: "It may have joined: see Settings › Company.",
  });
  if (!joined) throw new Error("Helm on this computer stopped meanwhile, and has not joined. Run this again.");
  if (!joined.ok) throw new Error(joined.error?.message ?? "Helm on this computer could not join.");
  return true;
}

/**
 * A computer that joins gets a new key. Puts it where `helm hub login` and `helm hub setup` wrote an old one of the same
 * person on this Hub, so that Claude Code, Codex and this command still work when the old key is signed out. `before`: the
 * key Helm had. The tools can have another one, as Helm used to copy its key between computers. `failed` also hears of a
 * tool whose key nobody can vouch for. Returns the changed files.
 */
export async function renewHubKey(
  joined: { hubUrl: string; hubId: string; email: string; key: string },
  before: string | undefined,
  deps: HubCliDeps & { failed: (file: string, error: Error) => void },
): Promise<string[]> {
  const hubUrl = normalizeHubUrl(joined.hubUrl);
  const { failed } = deps;
  const stored = readStoredHubCliCredentials(deps);
  const cliKey = stored?.url === hubUrl ? stored.apiKey : undefined;
  const toolKeys = readToolKeys(deps, failed).filter(({ providerUrl, key }) => providerUrl.startsWith(`${hubUrl}/p/`) && key !== joined.key);
  const old = new Set(before ? [before] : []);
  const unknown = new Set<string>();
  // Somebody may use the command line with another account than Helm.
  await Promise.all([...new Set([cliKey, ...toolKeys.map(({ key }) => key)])].map(async (key) => {
    if (!key || key === joined.key || old.has(key)) return;
    try {
      const { data } = await hubRequest<HubMeResponse>(hubUrl, "/api/me", { key, fetchImpl: deps.fetch ?? globalThis.fetch.bind(globalThis) });
      if (data.hubId === joined.hubId && (data.user ?? data).email?.toLowerCase() === joined.email.toLowerCase()) old.add(key);
    } catch (error) {
      // The command line's own key that was signed out already belongs to nobody. In a tool's file it can be one that the person entered.
      if (key === cliKey && error instanceof HubApiError && error.status === 401) old.add(key);
      else unknown.add(key);
    }
  }));
  for (const { tool, file, key } of toolKeys) {
    if (unknown.has(key)) failed(file, new Error(`the Hub does not say whose key stands there. To use the new one for ${tool}, run: helm hub setup ${tool}`));
  }
  const files = replaceToolKeys(toolKeys.filter(({ key }) => old.has(key)), joined.key, failed, deps);
  if (stored && cliKey && cliKey !== joined.key && old.has(cliKey)) {
    const { hubId, email, key: apiKey } = joined;
    try {
      files.push(saveHubCliCredentials({ ...stored, apiKey, account: { hubId, email }, updatedAt: (deps.now?.() ?? new Date()).toISOString() }, deps));
    } catch (error) {
      failed(hubCliCredentialsPath(deps), error as Error);
    }
  }
  return files;
}

/* ----------------------------- Arg Parsing ----------------------------- */

interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set([
  "--url",
  "--key",
  "--api-key",
  "--admin-key",
  "--name",
  "--base-url",
  "--models",
  "--variant",
  "--label",
  "--provider",
  "--model",
]);

function parseArgs(args: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      positional.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      if (eq > 0) {
        flags[arg.slice(0, eq)] = arg.slice(eq + 1);
      } else if (VALUE_FLAGS.has(arg)) {
        const next = args[i + 1];
        if (next === undefined || next.startsWith("--")) {
          throw new Error(`Missing value for ${arg}`);
        }
        flags[arg] = next;
        i++;
      } else {
        flags[arg] = true;
      }
    } else if (arg === "-h") {
      flags["--help"] = true;
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function stringFlag(flags: Record<string, string | boolean>, ...names: string[]): string | undefined {
  for (const name of names) {
    const val = flags[name];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return undefined;
}

function boolFlag(flags: Record<string, string | boolean>, ...names: string[]): boolean {
  return names.some((name) => flags[name] === true);
}

/* ----------------------------- Formatting ----------------------------- */

function formatUsd(amount: number): string {
  if (!Number.isFinite(amount)) return "$0.00";
  return `$${amount.toFixed(amount < 0.01 && amount > 0 ? 4 : 2)}`;
}

function formatResetTime(resetAt: string | null | undefined, now: Date): string {
  if (!resetAt) return "";
  const ts = Date.parse(resetAt);
  if (!Number.isFinite(ts)) return `resets ${resetAt}`;
  const diffMs = ts - now.getTime();
  if (diffMs <= 0) return "resets soon";
  const totalMin = Math.ceil(diffMs / 60_000);
  if (totalMin < 60) return `resets in ${totalMin}m`;
  const totalHours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (totalHours < 24) return remMin > 0 ? `resets in ${totalHours}h ${remMin}m` : `resets in ${totalHours}h`;
  const days = Math.floor(totalHours / 24);
  const remHours = totalHours % 24;
  return remHours > 0 ? `resets in ${days}d ${remHours}h` : `resets in ${days}d`;
}

export function renderQuotaBar(usedPercent: number, width = 10): string {
  const clamped = Math.max(0, Math.min(100, Math.round(usedPercent)));
  const filled = Math.round((clamped / 100) * width);
  return `[${"█".repeat(filled)}${"░".repeat(width - filled)}] ${String(clamped).padStart(3)}%`;
}

function formatBudgetLine(label: string, win: BudgetWindow | undefined, fallbackLimit: number | null | undefined, now: Date): string {
  if (win) {
    const reset = formatResetTime(win.resetAt, now);
    const resetPart = reset ? ` · ${reset}` : "";
    if (win.limitUsd != null) {
      const rem = win.remainingUsd != null ? Math.max(0, win.remainingUsd) : Math.max(0, win.limitUsd - win.spentUsd);
      return `  ${label.padEnd(10)} ${formatUsd(win.spentUsd)} / ${formatUsd(win.limitUsd)} (${formatUsd(rem)} left)${resetPart}`;
    }
    return `  ${label.padEnd(10)} ${formatUsd(win.spentUsd)} spent (no limit)${resetPart}`;
  }
  if (fallbackLimit != null) {
    return `  ${label.padEnd(10)} limit ${formatUsd(fallbackLimit)}`;
  }
  return `  ${label.padEnd(10)} no limit`;
}

function providerEndpoint(hubUrl: string, provider: HubProviderItem): string {
  if (provider.endpointUrl) return provider.endpointUrl;
  return `${normalizeHubUrl(hubUrl)}/p/${provider.slug}`;
}

function toolTypeMatch(tool: CodingTool): HubProviderType {
  return tool === "openai" ? "openai_compatible" : tool;
}

function providerTypeToTool(type: HubProviderType): CodingTool {
  return type === "openai_compatible" ? "openai" : type;
}

/** The enabled provider(s) for this tool that this person may use. */
function usable(providers: HubProviderItem[], tool: CodingTool, hasAccess = false): HubProviderItem[] {
  return providers.filter((p) => p.enabled && p.type === toolTypeMatch(tool) && (!hasAccess || !!p.access));
}

function pickProviderForTool(providers: HubProviderItem[], tool: CodingTool, explicitSlug?: string, hasAccess = false): HubProviderItem {
  if (explicitSlug) {
    if (isPooledProviderType(tool) && explicitSlug !== tool) {
      throw new Error(`'${tool}' has one shared pool on the Hub (/p/${tool}). Omit --provider.`);
    }
    const found = providers.find((p) => p.slug === explicitSlug || p.id === explicitSlug);
    if (!found) {
      const available = providers.map((p) => p.slug).join(", ") || "(none)";
      throw new Error(`Provider '${explicitSlug}' not found on Hub. Available providers: ${available}`);
    }
    if (hasAccess && !found.access) {
      throw new Error(`Provider '${found.slug}' is not allowed for your account.`);
    }
    return found;
  }
  const wantType = toolTypeMatch(tool);
  const matching = usable(providers, tool, hasAccess);
  if (matching.length === 0) {
    const available = providers.map((p) => `${p.slug} (${p.type}${p.enabled ? "" : ", disabled"})`).join(", ") || "(none)";
    throw new Error(`No enabled '${wantType}' provider found on Hub for ${tool}. Available: ${available}`);
  }
  return matching[0]!;
}

/* ----------------------------- Browser & Prompt ----------------------------- */

async function defaultOpenBrowser(url: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try {
    const cmd =
      platform === "darwin"
        ? ["open", url]
        : platform === "win32"
          ? ["cmd", "/c", "start", "", url]
          : ["xdg-open", url];
    const proc = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
    const code = await proc.exited;
    return code === 0;
  } catch {
    return false;
  }
}

async function defaultPromptLine(prompt: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await new Promise<string>((resolve) => {
      rl.question(prompt, (answer) => resolve(answer.trim()));
    });
  } finally {
    rl.close();
  }
}

async function defaultPromptSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) return (await Bun.stdin.text()).trim();
  process.stdout.write(prompt);
  const rl = createInterface({ input: process.stdin, output: new Writable({ write: (_chunk, _enc, done) => done() }), terminal: true });
  try {
    return await new Promise<string>((resolve) => {
      rl.once("line", (answer) => resolve(answer.trim()));
      rl.once("close", () => resolve(""));
    });
  } finally {
    rl.close();
    process.stdout.write("\n");
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function parseManualCallbackInput(
  raw: string,
): { callbackUrl?: string; code?: string; state?: string } {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("Empty callback input.");
  if (/^https?:\/\//i.test(trimmed)) {
    return { callbackUrl: trimmed };
  }
  const hashIdx = trimmed.indexOf("#");
  if (hashIdx > 0) {
    const code = trimmed.slice(0, hashIdx).trim();
    const state = trimmed.slice(hashIdx + 1).trim();
    return { code, ...(state ? { state } : {}) };
  }
  if (trimmed.includes("code=")) {
    const params = new URLSearchParams(trimmed.startsWith("?") ? trimmed.slice(1) : trimmed);
    const code = params.get("code")?.trim() || undefined;
    const state = params.get("state")?.trim() || undefined;
    if (code) return { code, ...(state ? { state } : {}) };
  }
  return { code: trimmed };
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function waitForLoopbackCallback(opts: {
  port: number;
  callbackPath: string;
  expectedState: string;
  timeoutMs: number;
}): {
  server: ReturnType<typeof Bun.serve>;
  promise: Promise<{ callbackUrl: string; code: string; state: string }>;
  stop: () => void;
} {
  const expectedPath = opts.callbackPath.startsWith("/") ? opts.callbackPath : `/${opts.callbackPath}`;
  let resolveCallback!: (value: { callbackUrl: string; code: string; state: string }) => void;
  let rejectCallback!: (err: Error) => void;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const promise = new Promise<{ callbackUrl: string; code: string; state: string }>((resolve, reject) => {
    resolveCallback = resolve;
    rejectCallback = reject;
  });

  const finishResolve = (val: { callbackUrl: string; code: string; state: string }) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolveCallback(val);
  };
  const finishReject = (err: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    rejectCallback(err);
  };

  // Bind the loopback listener before arming the timeout so a busy port never leaks a timer
  // that later rejects an unawaited promise.
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: opts.port,
    fetch(req) {
      const reqUrl = new URL(req.url);
      if (reqUrl.pathname !== expectedPath) {
        return new Response("Not Found", { status: 404 });
      }
      const oauthError = reqUrl.searchParams.get("error");
      if (oauthError) {
        const desc = reqUrl.searchParams.get("error_description") ?? oauthError;
        finishReject(new Error(`OAuth authorization failed: ${desc}`));
        return new Response(
          `<!doctype html><html><body><h2>Helm Hub OAuth Error</h2><p>${escapeHtml(desc)}</p></body></html>`,
          { status: 400, headers: { "content-type": "text/html; charset=utf-8" } },
        );
      }
      const code = reqUrl.searchParams.get("code");
      const state = reqUrl.searchParams.get("state") ?? "";
      if (!code) {
        return new Response("Missing code parameter", { status: 400 });
      }
      if (!state || (opts.expectedState && !constantTimeEqual(state, opts.expectedState))) {
        return new Response("Missing or mismatched state parameter", { status: 400 });
      }
      finishResolve({ callbackUrl: req.url, code, state });
      return new Response(
        "<!doctype html><html><body><h2>Helm Hub OAuth Connected</h2><p>Authorization received. You may close this tab and return to your terminal.</p></body></html>",
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    },
  });

  timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    rejectCallback(new Error(`Timed out waiting for OAuth callback on 127.0.0.1:${opts.port}${expectedPath}`));
  }, opts.timeoutMs);

  const stop = () => {
    settled = true;
    clearTimeout(timer);
    server.stop(true);
  };

  return { server, promise, stop };
}

/* ----------------------------- Subcommands ----------------------------- */

async function cmdLogin(args: string[], deps: HubCliDeps, out: (s: string) => void): Promise<number> {
  const { positional, flags } = parseArgs(args);
  if (boolFlag(flags, "--help")) {
    out("Usage: helm hub login '<invite link>' [--yes] [--no-daemon-sync]\n       helm hub login --url <url> --key <key> [--admin-key <key>] [--yes] [--no-daemon-sync]");
    return 0;
  }

  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  let rawUrl = stringFlag(flags, "--url") ?? positional[0];
  let key = stringFlag(flags, "--key", "--api-key") ?? positional[1];
  let adminKey = stringFlag(flags, "--admin-key");
  let joinedByDaemon = false;
  let agreed: string[] | undefined;

  if (!rawUrl) throw new Error("Give the invite link you were sent: helm hub login '<invite link>'");
  const invite = parseHubJoinLink(rawUrl);
  if (invite) {
    if (key || adminKey) throw new Error("An invite link needs no key.");
    joinedByDaemon = !boolFlag(flags, "--no-daemon-sync") && await joinWithLocalDaemon(invite, boolFlag(flags, "--yes"), deps);
    if (joinedByDaemon) {
      out("Helm on this computer has joined. What your company set up, and what is left for you to do, is in Settings › Company.");
      // One key per computer: this command uses the one helmd got.
      key = (await readLocalDaemonHubFallback(deps)).apiKey;
      if (!key) return 0;
    } else {
      const read = await requestHubJoin(invite, HubInviteSchema, { fetch: fetchImpl });
      await agreeToJoin(read, boolFlag(flags, "--yes"), deps);
      agreed = read.commands.map(({ command }) => command);
      key = (await requestHubJoin(invite, HubInviteAcceptedSchema, { accept: { deviceName: hostname().slice(0, 80) || "Computer", kind: "computer" }, fetch: fetchImpl })).apiKey.key;
    }
    rawUrl = invite.hubUrl;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid Hub URL: ${rawUrl}`);
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`Hub URL must start with http:// or https:// (got ${rawUrl})`);
  }
  const hubUrl = normalizeHubUrl(rawUrl);

  if (!key && !adminKey) {
    throw new Error(/\/join\/?(#|$)/.test(rawUrl) ? "That invite link is not complete. Put it in quotes, with all that comes after the #." : "Missing --key <key> (or --admin-key <key>).");
  }

  // Auto-detect hka_... bootstrap admin key passed via --key.
  if (key && key.startsWith("hka_") && !adminKey) {
    adminKey = key;
    key = undefined;
  }

  let verifiedUserSummary: string | undefined;
  let verifiedAdminSummary: string | undefined;
  let account: HubCliCredentials["account"];

  if (key) {
    const me = await hubRequest<HubMeResponse>(hubUrl, "/api/me", { key, fetchImpl });
    const u = me.data.user ?? me.data;
    const email = u.email ?? "";
    const name = u.name ?? "";
    const role = u.role ?? "member";
    if (me.data.hubId && email) account = { hubId: me.data.hubId, email };
    verifiedUserSummary = name && email ? `${name} <${email}> (${role})` : email || `${role}`;
  }

  if (adminKey) {
    const session = await hubRequest<HubSessionResponse>(hubUrl, "/api/session", { key: adminKey, fetchImpl });
    verifiedAdminSummary = `${session.data.authKind ?? "admin"} (${session.data.role ?? "admin"})`;
  }

  // A link never goes to helmd by another way than `hub.join`, which checks whose chats it holds.
  const synced = !!key && !invite && !boolFlag(flags, "--no-daemon-sync") && await syncToLocalDaemon(hubUrl, key, deps) === "synced";
  if (key && !invite && !synced) {
    // helmd takes the key and the template when it starts. One that runs took the key only, and the template is in its Settings.
    const userKey = key;
    const commands = await fetchSetupCommands(hubUrl, userKey, fetchImpl);
    await agreeToJoin({ commands, email: account?.email ?? "", hubName: parsedUrl.host }, boolFlag(flags, "--yes"), deps);
    agreed = commands.map(({ command }) => command);
  }

  // Before the old key is gone from the file below.
  const renewed = key && account ? await renewHubKey({ hubUrl, ...account, key }, undefined, { ...deps, failed: (file, error) => out(`  Could not change the key in ${file}: ${error.message}`) }) : [];
  const existing = readStoredHubCliCredentials(deps);
  const sameHub = existing?.url === hubUrl;
  const nextCreds: HubCliCredentials = {
    url: hubUrl,
    ...(key ? { apiKey: key, account, agreed } : sameHub && existing?.apiKey ? { apiKey: existing.apiKey, account: existing.account, agreed: existing.agreed } : {}),
    ...(adminKey ? { adminKey } : sameHub && existing?.adminKey ? { adminKey: existing.adminKey } : {}),
    updatedAt: (deps.now?.() ?? new Date()).toISOString(),
  };

  const savedPath = saveHubCliCredentials(nextCreds, deps);
  out(`Logged in to Helm Hub: ${hubUrl}`);
  if (verifiedUserSummary) out(`  User:  ${verifiedUserSummary}`);
  if (verifiedAdminSummary) out(`  Admin: ${verifiedAdminSummary}`);
  out(`  Saved: ${savedPath} (mode 0600)`);
  for (const file of renewed) if (file !== savedPath) out(`  Put the new key in ${file}`);

  if (invite) {
    if (!joinedByDaemon) out("  Helm is not connected on this computer yet. It connects when helmd starts, unless it is on a Hub or holds the chats of another account: then ask for a new link and run this again while helmd runs.");
  } else if (synced) {
    out("  Daemon: synced Hub configuration to local helmd.");
  }
  if (!nextCreds.apiKey && nextCreds.adminKey) {
    out("  Note: logged in with bootstrap admin key only. Add a user key (hk_...) to run 'helm hub setup'.");
  }
  return 0;
}

async function cmdStatus(deps: HubCliDeps, out: (s: string) => void): Promise<number> {
  const creds = await loadHubCliCredentials(deps);
  if (!creds) {
    throw new Error("Not logged in to Helm Hub. Run helm hub login '<invite link>' first.");
  }

  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const now = deps.now?.() ?? new Date();
  const primaryKey = creds.apiKey ?? creds.adminKey!;

  out(`Helm Hub: ${creds.url}`);

  if (creds.apiKey) {
    const me = await hubRequest<HubMeResponse>(creds.url, "/api/me", { key: creds.apiKey, fetchImpl });
    const u = me.data.user ?? me.data;
    const label = u.name && u.email ? `${u.name} <${u.email}>` : u.email || u.name || u.id || u.userId || "unknown";
    out(`Identity: ${label} [${u.role ?? "member"}] (${maskSecret(creds.apiKey)})`);
    if (creds.adminKey) out(`Admin key: configured (${maskSecret(creds.adminKey)})`);
    const limits = me.data.limits ?? me.data.budget;
    out("");
    out("Spend & Limits:");
    out(formatBudgetLine("5h:", limits?.window5h, u.limit5hUsd, now));
    out(formatBudgetLine("Weekly:", limits?.windowWeekly, u.limitWeeklyUsd, now));
    if (limits?.windowMonthlyUsd) {
      out(formatBudgetLine("Monthly:", limits.windowMonthlyUsd, null, now));
    }
  } else {
    const session = await hubRequest<HubSessionResponse>(creds.url, "/api/session", { key: creds.adminKey!, fetchImpl });
    out(`Identity: ${session.data.authKind ?? "admin_key"} [${session.data.role ?? "admin"}] (${maskSecret(creds.adminKey!)})`);
  }

  const provRes = await hubRequest<{ items: HubProviderItem[] }>(creds.url, "/api/providers", { key: primaryKey, fetchImpl });
  const providers = provRes.data.items ?? [];
  out("");
  out(`Providers (${providers.length}):`);
  if (providers.length === 0) {
    out("  (none configured — add one with 'helm hub provider add <claude|codex|antigravity>' or 'helm hub provider add openai_compatible <slug>')");
  } else {
    for (const p of providers) {
      const stateLabel = p.enabled ? "enabled" : "disabled";
      const accts =
        p.accountCount !== undefined
          ? `${p.activeAccountCount ?? 0}/${p.accountCount} accounts`
          : p.type === "openai_compatible"
            ? "api-key"
            : "";
      const meta = [p.type, stateLabel, accts].filter(Boolean).join(" · ");
      out(`  • ${p.slug.padEnd(16)} ${meta}`);
      out(`    ${providerEndpoint(creds.url, p)}`);
    }
  }

  const tools = detectInstalledTools({
    homeDir: deps.homeDir,
    env: deps.env,
    platform: deps.platform,
    which: deps.which,
  });
  out("");
  out("Local Coding CLIs:");
  for (const t of tools) {
    const installState = t.installed ? `installed (${t.path})` : "not installed";
    const configState = t.configured ? `configured -> ${t.configuredUrl}` : "not configured";
    const notePart = t.note ? ` (${t.note})` : "";
    out(`  • ${t.tool.padEnd(12)} ${installState} · ${configState}${notePart}`);
  }

  return 0;
}

async function cmdProviders(args: string[], deps: HubCliDeps, out: (s: string) => void): Promise<number> {
  const { flags } = parseArgs(args);
  if (boolFlag(flags, "--help")) {
    out("Usage: helm hub providers [--stats]");
    return 0;
  }

  const creds = await loadHubCliCredentials(deps);
  if (!creds) {
    throw new Error("Not logged in to Helm Hub. Run helm hub login '<invite link>' first.");
  }
  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const now = deps.now?.() ?? new Date();

  if (boolFlag(flags, "--stats")) {
    const adminKey = creds.adminKey ?? creds.apiKey!;
    const statsRes = await hubRequest<{ items: HubProviderStatsItem[] }>(creds.url, "/api/admin/providers/stats?refresh=1", {
      key: adminKey,
      fetchImpl,
    });
    const items = statsRes.data.items ?? [];
    if (items.length === 0) {
      out("No providers configured on Helm Hub.");
      return 0;
    }
    for (const p of items) {
      const activeCount = p.accounts.filter((a) => !a.disabled).length;
      out(`${p.slug} (${p.name}) · ${p.type} · ${p.enabled ? "enabled" : "disabled"} · ${activeCount}/${p.accounts.length} active · ${creds.url}/p/${p.slug}`);
      if (p.accounts.length === 0) {
        out("  (no accounts yet)");
        continue;
      }
      for (const acct of p.accounts) {
        const who = acct.email || acct.label || acct.id;
        const plan = acct.kind === "api_key" ? " (API key)" : acct.planType ? ` (${acct.planType})` : "";
        const status = acct.disabled ? "disabled" : "active";
        out(`  • ${who}${plan} [${status}]`);
        const windows = acct.quota?.windows ?? [];
        for (const w of windows) {
          const pct =
            typeof w.usedPercent === "number"
              ? w.usedPercent
              : typeof w.remainingPercent === "number"
                ? 100 - w.remainingPercent
                : undefined;
          const label = (w.label || w.name).padEnd(10);
          const bar = pct !== undefined ? renderQuotaBar(pct) : "[   n/a    ]";
          const reset = formatResetTime(w.resetAt, now);
          const suffix = [w.status && w.status !== "allowed" ? w.status : "", reset].filter(Boolean).join(" · ");
          out(`    ${label} ${bar}${suffix ? `  ${suffix}` : ""}`);
        }
        if (acct.quota?.credits?.hasCredits) {
          const bal = acct.quota.credits.unlimited ? "unlimited" : String(acct.quota.credits.balance ?? "n/a");
          out(`    credits    ${bal}`);
        }
        if (acct.quota?.error) out(`    quota err: ${acct.quota.error}`);
        if (acct.lastError) out(`    last err:  ${acct.lastError}`);
      }
    }
    return 0;
  }

  const key = creds.apiKey ?? creds.adminKey!;
  const provRes = await hubRequest<{ items: HubProviderItem[] }>(creds.url, "/api/providers", { key, fetchImpl });
  const providers = provRes.data.items ?? [];
  if (providers.length === 0) {
    out("No providers configured on Helm Hub.");
    return 0;
  }
  for (const p of providers) {
    const models = p.models ?? p.configSummary?.models;
    const acctStr = p.accountCount !== undefined ? ` · ${p.activeAccountCount ?? 0}/${p.accountCount} accounts` : "";
    const protoStr = p.protocol ? ` · ${p.protocol}` : "";
    out(`${p.slug} (${p.name}) · ${p.type}${protoStr} · ${p.enabled ? "enabled" : "disabled"}${acctStr}`);
    out(`  URL: ${providerEndpoint(creds.url, p)}`);
    if (models && models.length > 0) {
      out(`  Models: ${models.join(", ")}`);
    }
  }
  return 0;
}

async function cmdProvider(args: string[], deps: HubCliDeps, out: (s: string) => void): Promise<number> {
  const sub = args[0];
  if (!sub || sub === "--help" || sub === "-h") {
    out(
      "Usage: helm hub provider add <claude|codex|antigravity> [--models m1,m2] [--variant consumer|unified] [--client-id <id>] [--client-secret <secret>]\n       helm hub provider add openai_compatible <slug> --base-url <url> [--name <name>] [--api-key <key>] [--models m1,m2]",
    );
    return 0;
  }
  if (sub === "list" || sub === "ls") {
    return cmdProviders(args.slice(1), deps, out);
  }
  if (sub === "first") {
    const [slug, rawKind] = args.slice(1);
    const kind = HubAccountKindSchema.safeParse(rawKind);
    if (!slug || !kind.success) throw new Error("Usage: helm hub provider first <claude|codex> <subscription|api_key>");
    await adminRequest(deps, "PATCH", `/api/admin/providers/${encodeURIComponent(slug)}`, { config: { firstKind: kind.data } });
    out(`'${slug}' now uses ${kind.data === "api_key" ? "API keys" : "subscriptions"} first`);
    return 0;
  }
  if (sub !== "add") {
    throw new Error(`Unknown provider subcommand '${sub}'. Expected 'add', 'first' or 'list'.`);
  }

  const { positional, flags } = parseArgs(args.slice(1));
  if (boolFlag(flags, "--help")) {
    out(
      "Usage: helm hub provider add <claude|codex|antigravity> [--models m1,m2] [--variant consumer|unified] [--client-id <id>] [--client-secret <secret>]\n       helm hub provider add openai_compatible <slug> --base-url <url> [--name <name>] [--api-key <key>] [--models m1,m2]",
    );
    return 0;
  }

  const rawType = (positional[0] ?? "").trim().toLowerCase().replace(/-/g, "_");
  const rawSlug = (positional[1] ?? "").trim().toLowerCase();

  if (!VALID_PROVIDER_TYPES.has(rawType as HubProviderType)) {
    throw new Error(
      `Invalid provider type '${positional[0] ?? ""}'. Expected one of: claude, codex, antigravity, openai_compatible.`,
    );
  }
  const type = rawType as HubProviderType;
  const pooled = isPooledProviderType(type);
  if (pooled && rawSlug && rawSlug !== type) {
    throw new Error(`Provider type '${type}' has one shared pool at /p/${type} (no custom slug). Run 'helm hub provider add ${type}'.`);
  }
  const slug = pooled ? type : rawSlug;
  if (!slug || !SLUG_RE.test(slug)) {
    throw new Error(`Invalid provider slug '${slug}'. Must match /^[a-z0-9][a-z0-9_-]{0,63}$/.`);
  }

  const creds = await loadHubCliCredentials(deps);
  if (!creds) {
    throw new Error("Not logged in to Helm Hub. Run helm hub login '<invite link>' first.");
  }
  const adminKey = creds.adminKey ?? creds.apiKey!;

  const name = pooled ? HUB_POOLED_PROVIDER_NAMES[type] : (stringFlag(flags, "--name") ?? `OpenAI (${slug})`);
  const baseUrl = stringFlag(flags, "--base-url");
  const apiKey = stringFlag(flags, "--api-key", "--key");
  const modelsRaw = stringFlag(flags, "--models");
  const variant = stringFlag(flags, "--variant");
  const oauthClientId = stringFlag(flags, "--client-id");
  const oauthClientSecret = stringFlag(flags, "--client-secret");

  if (type === "openai_compatible" && !baseUrl) {
    throw new Error("openai_compatible provider requires --base-url <url>.");
  }
  if (apiKey && type !== "openai_compatible") {
    throw new Error(`--api-key is only for openai_compatible providers. Create '${slug}' without it, then run 'helm hub add-key ${slug}'.`);
  }
  if (variant && variant !== "consumer" && variant !== "unified") {
    throw new Error(`Invalid --variant '${variant}'. Expected 'consumer' or 'unified'.`);
  }

  const config: Record<string, unknown> = {};
  if (baseUrl) config.baseUrl = baseUrl;
  if (apiKey) config.apiKey = apiKey;
  if (modelsRaw) {
    config.models = modelsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  if (variant) config.clientVariant = variant;
  if (oauthClientId) config.oauthClientId = oauthClientId;
  if (oauthClientSecret) config.oauthClientSecret = oauthClientSecret;

  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const res = await hubRequest<{ provider: HubProviderItem }>(creds.url, "/api/admin/providers", {
    method: "POST",
    key: adminKey,
    body: {
      slug,
      name,
      type,
      ...(Object.keys(config).length > 0 ? { config } : {}),
    },
    fetchImpl,
  });

  const provider = res.data.provider ?? ({ id: slug, slug, name, type, enabled: true } as HubProviderItem);
  out(`Created provider '${provider.slug}' (${provider.type})`);
  out(`  Endpoint: ${providerEndpoint(creds.url, provider)}`);
  if (type !== "openai_compatible") {
    out(`  Next:     helm hub auth ${provider.slug}${HUB_API_KEY_PROVIDER_TYPES.includes(type) ? ` (subscription) or helm hub add-key ${provider.slug} (API key)` : ""}`);
  }
  return 0;
}

/** One request with the admin key (or an admin's own key). */
async function adminRequest<T>(deps: HubCliDeps, method: string, path: string, body?: unknown): Promise<T> {
  const creds = await loadHubCliCredentials(deps);
  if (!creds) throw new Error("Not logged in to Helm Hub. Run helm hub login '<invite link>' first.");
  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  return (await hubRequest<T>(creds.url, path, { method, key: creds.adminKey ?? creds.apiKey!, body, fetchImpl })).data;
}

async function cmdAddKey(args: string[], deps: HubCliDeps, out: (s: string) => void): Promise<number> {
  const { positional, flags } = parseArgs(args);
  const [slug, extra] = positional;
  // A key among the arguments would end up in the shell's history and in every process list.
  if (extra || flags["--api-key"] || flags["--key"]) throw new Error("Do not put the API key on the command line. Run 'helm hub add-key <slug>' and paste it when asked, or pipe it in.");
  if (!slug || boolFlag(flags, "--help")) {
    out("Usage: helm hub add-key <slug> [--label <label>]");
    return slug || boolFlag(flags, "--help") ? 0 : 1;
  }
  const label = stringFlag(flags, "--label");
  const apiKey = await (deps.promptSecret ?? defaultPromptSecret)(`API key for '${slug}' (not shown): `);
  if (!apiKey) throw new Error("No API key given.");
  const { account } = await adminRequest<OAuthCompleteResponse>(deps, "POST", `/api/admin/providers/${encodeURIComponent(slug)}/accounts`, { apiKey, ...(label ? { label } : {}) });
  out(`Added API key '${account?.label ?? "API key"}' to '${slug}'. It is not shown again.`);
  return 0;
}

async function cmdUser(args: string[], deps: HubCliDeps, out: (s: string) => void): Promise<number> {
  const [sub, email, rawAccess] = args;
  const access = HubAccountAccessSchema.safeParse(rawAccess);
  if (sub !== "accounts" || !email || !access.success) throw new Error("Usage: helm hub user accounts <email> <any|subscription|api_key>");
  const { users } = await adminRequest<{ users: { id: string; email: string }[] }>(deps, "GET", "/api/admin/users");
  const user = users.find((u) => u.email.toLowerCase() === email.toLowerCase());
  if (!user) throw new Error(`No user with the email '${email}' on this Hub.`);
  await adminRequest(deps, "PATCH", `/api/admin/users/${encodeURIComponent(user.id)}`, { accountAccess: access.data });
  out(`${user.email} may now use ${{ any: "subscriptions and API keys", subscription: "subscriptions only", api_key: "API keys only" }[access.data]}`);
  return 0;
}

async function cmdAuth(args: string[], deps: HubCliDeps, out: (s: string) => void): Promise<number> {
  const { positional, flags } = parseArgs(args);
  if (boolFlag(flags, "--help") || positional.length === 0) {
    out("Usage: helm hub auth <slug> [--label <label>] [--variant consumer|unified] [--no-browser]");
    return positional.length === 0 && !boolFlag(flags, "--help") ? 1 : 0;
  }

  const slug = positional[0]!.trim();
  const label = stringFlag(flags, "--label");
  const variant = stringFlag(flags, "--variant");
  const noBrowser = boolFlag(flags, "--no-browser");

  const creds = await loadHubCliCredentials(deps);
  if (!creds) {
    throw new Error("Not logged in to Helm Hub. Run helm hub login '<invite link>' first.");
  }
  const adminKey = creds.adminKey ?? creds.apiKey!;
  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const openBrowser = deps.openBrowser ?? ((url: string) => defaultOpenBrowser(url, deps.platform));
  const promptLine = deps.promptLine ?? defaultPromptLine;

  const startRes = await hubRequest<OAuthStartResponse>(creds.url, `/api/admin/providers/${encodeURIComponent(slug)}/oauth/start`, {
    method: "POST",
    key: adminKey,
    body: {
      ...(label ? { label } : {}),
      ...(variant ? { clientVariant: variant } : {}),
    },
    fetchImpl,
  });
  const start = startRes.data;

  let completionPayload: { callbackUrl?: string; code?: string; state?: string };

  if (!noBrowser && start.callbackPort > 0) {
    let listener: ReturnType<typeof waitForLoopbackCallback> | undefined;
    try {
      listener = waitForLoopbackCallback({
        port: start.callbackPort,
        callbackPath: start.callbackPath || "/callback",
        expectedState: start.state,
        timeoutMs: deps.oauthTimeoutMs ?? 5 * 60_000,
      });
    } catch (err) {
      out(`Loopback port ${start.callbackPort} unavailable (${err instanceof Error ? err.message : String(err)}); falling back to manual paste.`);
    }

    if (listener) {
      try {
        out(`Opening browser for ${start.providerType || slug} OAuth...`);
        out(`  Authorize URL: ${start.authorizeUrl}`);
        out(`  Listening on:  http://127.0.0.1:${start.callbackPort}${start.callbackPath}`);
        await openBrowser(start.authorizeUrl);
        completionPayload = await listener.promise;
      } finally {
        listener.stop();
      }
    } else {
      out(`Open this URL in your browser to authorize ${start.providerType || slug}:`);
      out(`  ${start.authorizeUrl}`);
      const pasted = await promptLine("Paste the full redirect URL (or code#state): ");
      completionPayload = parseManualCallbackInput(pasted);
    }
  } else {
    out(`Open this URL in your browser to authorize ${start.providerType || slug}:`);
    out(`  ${start.authorizeUrl}`);
    const pasted = await promptLine("Paste the full redirect URL (or code#state): ");
    completionPayload = parseManualCallbackInput(pasted);
  }

  const completeRes = await hubRequest<OAuthCompleteResponse>(
    creds.url,
    `/api/admin/providers/${encodeURIComponent(slug)}/oauth/complete`,
    {
      method: "POST",
      key: adminKey,
      body: {
        sessionId: start.sessionId,
        ...completionPayload,
        ...(label ? { label } : {}),
      },
      fetchImpl,
    },
  );

  const acct = completeRes.data.account;
  const identity = acct?.email || acct?.label || acct?.id || "connected";
  const plan = acct?.planType ? ` (${acct.planType})` : "";
  out(`Connected OAuth account for '${slug}': ${identity}${plan}`);
  if (acct?.id) out(`  Account ID: ${acct.id}`);
  return 0;
}

function printSetupResult(res: ToolSetupResult, out: (s: string) => void): void {
  const prefix = res.dryRun ? "[dry-run] " : "";
  out(`${prefix}${res.tool} -> ${res.providerUrl} (provider: ${res.providerSlug})`);
  for (const act of res.actions) {
    out(`  ${prefix}[${act.action}] ${act.file}: ${act.summary}`);
  }
  if (res.shellExports && res.shellExports.length > 0 && !res.shellProfile) {
    out("  Shell exports (paste into your shell, or re-run without --no-shell to persist):");
    for (const line of res.shellExports) {
      out(`    ${line}`);
    }
  }
  for (const warn of res.warnings) {
    out(`  Warning: ${warn}`);
  }
}

async function cmdSetup(args: string[], deps: HubCliDeps, out: (s: string) => void): Promise<number> {
  const { positional, flags } = parseArgs(args);
  if (boolFlag(flags, "--help")) {
    out("Usage: helm hub setup [claude|codex|antigravity|openai|all] [--provider <slug>] [--no-shell] [--dry-run]");
    return 0;
  }

  const rawTarget = positional[0] ?? "all";
  const target = normalizeToolName(rawTarget);
  if (!target) {
    throw new Error(`Unknown tool '${rawTarget}'. Expected one of: claude, codex, antigravity (agy), openai, all.`);
  }

  const explicitSlug = stringFlag(flags, "--provider");
  // Shell profile updates are enabled by default; --no-shell opts out (--shell remains accepted as a no-op).
  const writeShell = !boolFlag(flags, "--no-shell");
  const dryRun = boolFlag(flags, "--dry-run");
  const model = stringFlag(flags, "--model");

  const creds = await loadHubCliCredentials(deps);
  if (!creds) {
    throw new Error("Not logged in to Helm Hub. Run helm hub login '<invite link>' first.");
  }
  if (!creds.apiKey) {
    throw new Error(
      "A user API key (hk_...) is required to configure local coding CLIs (bootstrap admin keys hka_... cannot call proxy endpoints). Run 'helm hub login --url <url> --key hk_...'.",
    );
  }

  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const provRes = await hubRequest<{ items: HubProviderItem[]; vendors?: unknown[] }>(creds.url, "/api/providers", {
    key: creds.apiKey,
    fetchImpl,
  });
  const providers = provRes.data.items ?? [];
  const hasAccess = Array.isArray(provRes.data.vendors);

  const toolOpts = {
    homeDir: deps.homeDir,
    env: deps.env,
    platform: deps.platform,
    which: deps.which,
  };

  let targets: Array<{ tool: CodingTool; provider: HubProviderItem }> = [];
  if (target === "all") {
    if (explicitSlug) {
      const provider = pickProviderForTool(providers, "openai", explicitSlug, hasAccess);
      targets = [{ tool: providerTypeToTool(provider.type), provider }];
    } else {
      const detected = detectInstalledTools(toolOpts);
      for (const item of detected) {
        if (!item.installed) continue;
        const [match] = usable(providers, item.tool, hasAccess);
        if (match) targets.push({ tool: item.tool, provider: match });
      }
      if (targets.length === 0) {
        const installedNames = detected.filter((d) => d.installed).map((d) => d.tool);
        if (installedNames.length === 0) {
          out("No supported local coding CLIs (claude, codex, agy) detected on PATH.");
          out("To configure a specific tool anyway, run e.g. 'helm hub setup claude' or 'helm hub setup openai'.");
        } else {
          out(`Detected local CLI(s) (${installedNames.join(", ")}), but no matching enabled Hub provider was found.`);
        }
        return 0;
      }
    }
  } else {
    const provider = pickProviderForTool(providers, target, explicitSlug, hasAccess);
    targets = [{ tool: target, provider }];
  }

  const reloadProfiles = new Set<string>();
  for (const { tool, provider } of targets) {
    const slug = isPooledProviderType(provider.type) ? provider.type : provider.slug;
    const result = setupTool(tool, {
      ...toolOpts,
      hubUrl: creds.url,
      slug,
      apiKey: creds.apiKey,
      writeShell,
      dryRun,
      ...(model ? { model } : {}),
    });
    printSetupResult(result, out);
    if (!dryRun && result.shellProfile && result.shellNeedsReload) {
      reloadProfiles.add(result.shellProfile);
    }
  }

  if (reloadProfiles.size > 0) {
    const home = resolveHomeDir(deps);
    for (const profile of reloadProfiles) {
      const display = formatShellProfilePath(profile, home);
      out("");
      out(`Next: run 'source ${display}' (or open a new shell) so this terminal picks up the new env vars.`);
    }
  }

  return 0;
}

async function cmdUnsetup(args: string[], deps: HubCliDeps, out: (s: string) => void): Promise<number> {
  const { positional, flags } = parseArgs(args);
  if (boolFlag(flags, "--help")) {
    out("Usage: helm hub unsetup [claude|codex|antigravity|openai|all] [--dry-run]");
    return 0;
  }

  const rawTarget = positional[0] ?? "all";
  const target = normalizeToolName(rawTarget);
  if (!target) {
    throw new Error(`Unknown tool '${rawTarget}'. Expected one of: claude, codex, antigravity (agy), openai, all.`);
  }
  const dryRun = boolFlag(flags, "--dry-run");
  const tools: CodingTool[] = target === "all" ? ["claude", "codex", "antigravity", "openai"] : [target];
  let anyChanged = false;

  for (const tool of tools) {
    const res = unsetupTool(tool, {
      homeDir: deps.homeDir,
      env: deps.env,
      platform: deps.platform,
      which: deps.which,
      dryRun,
    });
    if (res.changed || res.actions.length > 0) {
      anyChanged = true;
      const prefix = dryRun ? "[dry-run] " : "";
      out(`${prefix}Unconfigured ${tool}:`);
      for (const act of res.actions) {
        out(`  ${prefix}[${act.action}] ${act.file}: ${act.summary}`);
      }
    }
  }

  if (!anyChanged) {
    out("No Helm Hub CLI configurations found to restore.");
  }
  return 0;
}

/* ----------------------------- Main Entrypoint ----------------------------- */

export async function runHubCli(args: string[], deps: HubCliDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((line: string) => console.log(line));
  const errOut = deps.stderr ?? ((line: string) => console.error(line));
  const sub = args[0];

  if (!sub || sub === "--help" || sub === "-h" || sub === "help") {
    out(HUB_HELP);
    return 0;
  }

  try {
    switch (sub) {
      case "login":
        return await cmdLogin(args.slice(1), deps, out);
      case "status":
        return await cmdStatus(deps, out);
      case "providers":
        return await cmdProviders(args.slice(1), deps, out);
      case "provider":
        return await cmdProvider(args.slice(1), deps, out);
      case "auth":
        return await cmdAuth(args.slice(1), deps, out);
      case "add-key":
        return await cmdAddKey(args.slice(1), deps, out);
      case "user":
        return await cmdUser(args.slice(1), deps, out);
      case "setup":
        return await cmdSetup(args.slice(1), deps, out);
      case "unsetup":
        return await cmdUnsetup(args.slice(1), deps, out);
      default:
        errOut(`helm hub: unknown subcommand '${sub}'. Run 'helm hub --help' for usage.`);
        return 1;
    }
  } catch (error) {
    errOut(`helm hub ${sub}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
