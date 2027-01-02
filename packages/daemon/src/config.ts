import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { resolveHomeDir } from "./util/home-dir";
import { dirname, join } from "node:path";
import { randomToken } from "./util/crypto";
import type { LogLevel } from "./util/log";
import pkg from "../package.json" with { type: "json" };

/** Substituted at bundle time by `scripts/build-binary.ts` (`--define`) for release binaries. */
declare const __HELM_VERSION__: string | undefined;

export const HELMD_VERSION: string = typeof __HELM_VERSION__ === "string" ? __HELM_VERSION__ : pkg.version;
/** True for release binaries built by `scripts/build-binary.ts` (vs. running from source). */
export const HELMD_RELEASE_BUILD: boolean = typeof __HELM_VERSION__ === "string";
export const DEFAULT_PORT = 4242;

/**
 * Default `host`: always listen on `127.0.0.1`, and also on this machine's
 * Tailscale IPv4 when Tailscale is up. Never binds LAN / public interfaces.
 */
export const AUTO_HOST = "auto";

/** `auto` (or its spelled-out alias `loopback+tailscale`): loopback plus the Tailscale IP. */
export const isAutoHost = (host: string): boolean => host === AUTO_HOST || host === "loopback+tailscale";

/** Host a client on this machine dials to reach a daemon configured with `host`. */
export function localConnectHost(host: string): string {
  return isAutoHost(host) || host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
}

/** `http://host:port`, bracketing IPv6 literals. */
export const httpUrl = (host: string, port: number): string => `http://${host.includes(":") ? `[${host}]` : host}:${port}`;

export interface DaemonConfig {
  /** `auto` (default: loopback + Tailscale IPv4), or one explicit address to bind verbatim (`HELM_HOST`). */
  host: string;
  port: number;
  /** Directory for the database, credentials, secrets, MCP registry and browser profiles. */
  dataDir: string;
  /** SQLite file (`:memory:` for ephemeral pods). */
  dbPath: string;
  /** Owner bearer token for remote clients (mobile, remote desktop, MCP). */
  ownerToken: string;
  /** True when the owner token came from `HELM_TOKEN` / an override, so credentials.json does not decide it at startup. */
  ownerTokenPinned: boolean;
  /** Token for the `hello` frame of Helm's plugin in Ardia. Its name is the one in credentials.json. */
  chromeToken: string;
  /** Shared secret for pod-to-pod mesh calls (replaced live when this pod joins another mesh). */
  meshToken: string;
  /** True when the mesh token came from `HELM_MESH_TOKEN` / an override, so credentials.json does not decide it at startup. */
  meshTokenPinned: boolean;
  podName: string;
  /** Advertised base URL other pods use to reach this one. */
  advertiseUrl?: string;
  /** Explicit peer base URLs (`HELM_PEERS`). */
  peers: string[];
  /** Discover peers via `tailscale status --json` when the CLI is present. */
  tailscale: boolean;
  /** Trust unauthenticated loopback requests (local desktop app) when Host/Origin are local. */
  allowLoopbackNoAuth: boolean;
  /** Extra browser origins allowed for CORS / WebSocket upgrades. */
  allowedOrigins: string[];
  syncIntervalMs: number;
  /** Max agent loop turns per run. */
  maxAgentTurns: number;
  enablePlaywright: boolean;
  playwrightHeadless: boolean;
  logLevel: LogLevel;
  /** Built Helm interface served at `/app/` (`HELM_WEB_DIR`); off when unset. */
  webDir?: string;
  /** Slack connector (secrets are `env:` / `secret:` references or raw env values read at startup). */
  slack: {
    botToken?: string;
    appToken?: string;
    ownerUserId?: string;
    botUserId?: string;
    apiBaseUrl: string;
    socketMode: boolean;
  };
  github: { reviewerLogin?: string };
}

export type DaemonConfigInput = Partial<Omit<DaemonConfig, "slack" | "github" | "meshTokenPinned" | "ownerTokenPinned">> & {
  slack?: Partial<DaemonConfig["slack"]>;
  github?: Partial<DaemonConfig["github"]>;
};

interface StoredCredentials {
  ownerToken: string;
  chromeToken: string;
  meshToken: string;
}

/** Load (or create, 0600) the locally persisted pairing tokens. */
export function loadOrCreateCredentials(dataDir: string): StoredCredentials {
  const file = join(dataDir, "credentials.json");
  let existing: Partial<StoredCredentials> = {};
  if (existsSync(file)) {
    try {
      const parsed: Partial<StoredCredentials> = JSON.parse(readFileSync(file, "utf8")) ?? {};
      if (typeof parsed.ownerToken === "string") existing.ownerToken = parsed.ownerToken;
      if (typeof parsed.chromeToken === "string") existing.chromeToken = parsed.chromeToken;
      if (typeof parsed.meshToken === "string") existing.meshToken = parsed.meshToken;
      if (existing.ownerToken && existing.chromeToken && existing.meshToken) return existing as StoredCredentials;
    } catch {
      // fall through and regenerate
    }
  }
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const creds: StoredCredentials = {
    ownerToken: existing.ownerToken || randomToken(),
    chromeToken: existing.chromeToken || randomToken(),
    meshToken: existing.meshToken || randomToken(),
  };
  writeFileSync(file, JSON.stringify(creds, null, 2), { mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // best effort on platforms without POSIX modes
  }
  return creds;
}

/**
 * Write a JSON file readable only by the owner (0600), atomically and crash-safely via
 * a flushed temp file + rename. On a crash in between, either the old or the new file is
 * present intact — never an empty or truncated file.
 */
export function writePrivateJson(file: string, value: unknown): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify(value, null, 2);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, "w", 0o600);
    writeFileSync(fd, payload, "utf8");
    try {
      fsyncSync(fd);
    } catch {
      // Some virtual filesystems do not support fsync; atomic rename still protects against partial writes.
    }
    closeSync(fd);
    fd = undefined;
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // best effort on platforms without POSIX modes
    }
    // On Windows another local reader (Blood app, antivirus) can transiently lock the destination; retry briefly.
    let lastErr: unknown;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(tmp, file);
        return;
      } catch (err) {
        const code = (err as { code?: string })?.code;
        if (attempt < 5 && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
          lastErr = err;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  } catch (err) {
    if (fd !== undefined) {
      try { closeSync(fd); } catch { /* ignore */ }
    }
    try { unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

function readExistingCredentials(dataDir: string): Partial<StoredCredentials> {
  const file = join(dataDir, "credentials.json");
  if (!existsSync(file)) return {};
  try {
    const parsed: Partial<StoredCredentials> = JSON.parse(readFileSync(file, "utf8")) ?? {};
    return {
      ...(typeof parsed.ownerToken === "string" && parsed.ownerToken ? { ownerToken: parsed.ownerToken } : {}),
      ...(typeof parsed.chromeToken === "string" && parsed.chromeToken ? { chromeToken: parsed.chromeToken } : {}),
      ...(typeof parsed.meshToken === "string" && parsed.meshToken ? { meshToken: parsed.meshToken } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Replace the persisted mesh token in `<dataDir>/credentials.json` (0600), keeping the other tokens.
 * When `credentials.json` is absent or unreadable, preserves `fallback` (the running daemon's live keys)
 * rather than generating divergent random tokens.
 */
export function storeMeshToken(
  dataDir: string,
  meshToken: string,
  fallback?: { ownerToken?: string; chromeToken?: string },
): void {
  const existing = readExistingCredentials(dataDir);
  if (existing.meshToken === meshToken && existing.ownerToken && existing.chromeToken) return;
  const next: StoredCredentials = {
    ownerToken: existing.ownerToken || fallback?.ownerToken || randomToken(),
    chromeToken: existing.chromeToken || fallback?.chromeToken || randomToken(),
    meshToken,
  };
  writePrivateJson(join(dataDir, "credentials.json"), next);
}

/**
 * Replace the persisted owner token in `<dataDir>/credentials.json` (0600), keeping the other tokens.
 * When `credentials.json` is absent or unreadable, preserves `fallback` (the running daemon's live keys)
 * rather than generating divergent random tokens.
 */
export function storeOwnerToken(
  dataDir: string,
  ownerToken: string,
  fallback?: { chromeToken?: string; meshToken?: string },
): void {
  const existing = readExistingCredentials(dataDir);
  if (existing.ownerToken === ownerToken && existing.chromeToken && existing.meshToken) return;
  const next: StoredCredentials = {
    ownerToken,
    chromeToken: existing.chromeToken || fallback?.chromeToken || randomToken(),
    meshToken: existing.meshToken || fallback?.meshToken || randomToken(),
  };
  writePrivateJson(join(dataDir, "credentials.json"), next);
}

const bool = (v: string | undefined, fallback: boolean): boolean =>
  v === undefined || v === "" ? fallback : !/^(0|false|no|off)$/i.test(v);

const list = (v: string | undefined): string[] =>
  (v ?? "")
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

/** The data of the person at this computer. A test that forgets to name a folder must fail, not work on it. */
function realDataDir(env: Record<string, string | undefined>): string {
  const envHome = env.HOME?.trim() || env.USERPROFILE?.trim();
  if (process.env.NODE_ENV === "test" && (env === process.env || !envHome)) {
    throw new Error("A test needs its own data folder: set dataDir or HELM_DATA_DIR.");
  }
  return join(resolveHomeDir(env), ".helm");
}

/** Resolve configuration from env + overrides. Tokens auto-generate and persist under `dataDir`. */
export function resolveConfig(input: DaemonConfigInput = {}, env: Record<string, string | undefined> = process.env): DaemonConfig {
  const dataDir = input.dataDir ?? env.HELM_DATA_DIR ?? realDataDir(env);
  const ownerToken = input.ownerToken || env.HELM_TOKEN || undefined;
  const chromeToken = input.chromeToken || env.HELM_CHROME_TOKEN || undefined;
  const meshToken = input.meshToken || env.HELM_MESH_TOKEN || undefined;
  const stored = ownerToken && chromeToken && meshToken ? { ownerToken, chromeToken, meshToken } : loadOrCreateCredentials(dataDir);
  return {
    host: input.host || env.HELM_HOST?.trim() || AUTO_HOST,
    port: input.port ?? (env.HELM_PORT ? Number(env.HELM_PORT) : DEFAULT_PORT),
    dataDir,
    dbPath: input.dbPath ?? env.HELM_DB_PATH ?? join(dataDir, "helm.db"),
    ownerToken: ownerToken ?? stored.ownerToken,
    ownerTokenPinned: !!ownerToken,
    chromeToken: chromeToken ?? stored.chromeToken,
    meshToken: meshToken ?? stored.meshToken,
    meshTokenPinned: !!meshToken,
    podName: input.podName ?? env.HELM_POD_NAME ?? hostname(),
    advertiseUrl: input.advertiseUrl ?? env.HELM_ADVERTISE_URL,
    peers: input.peers ?? list(env.HELM_PEERS),
    // A test that doesn't ask for it must not listen on, or look around in, the real tailnet of this computer.
    tailscale: input.tailscale ?? bool(env.HELM_TAILSCALE, process.env.NODE_ENV !== "test"),
    allowLoopbackNoAuth: input.allowLoopbackNoAuth ?? bool(env.HELM_ALLOW_LOOPBACK_NOAUTH, true),
    allowedOrigins: input.allowedOrigins ?? list(env.HELM_ALLOWED_ORIGINS),
    syncIntervalMs: input.syncIntervalMs ?? Number(env.HELM_SYNC_INTERVAL_MS ?? 5000),
    maxAgentTurns: input.maxAgentTurns ?? Number(env.HELM_MAX_AGENT_TURNS ?? 24),
    enablePlaywright: input.enablePlaywright ?? bool(env.HELM_PLAYWRIGHT, true),
    playwrightHeadless: input.playwrightHeadless ?? bool(env.HELM_PLAYWRIGHT_HEADLESS, true),
    logLevel: input.logLevel ?? ((env.HELM_LOG_LEVEL as LogLevel | undefined) ?? "info"),
    webDir: input.webDir ?? (env.HELM_WEB_DIR?.trim() || undefined),
    slack: {
      botToken: input.slack?.botToken ?? env.SLACK_BOT_TOKEN,
      appToken: input.slack?.appToken ?? env.SLACK_APP_TOKEN,
      ownerUserId: input.slack?.ownerUserId ?? env.HELM_SLACK_OWNER_ID,
      botUserId: input.slack?.botUserId ?? env.HELM_SLACK_BOT_USER_ID,
      apiBaseUrl: input.slack?.apiBaseUrl ?? env.SLACK_API_BASE_URL ?? "https://slack.com/api",
      socketMode: input.slack?.socketMode ?? bool(env.HELM_SLACK_SOCKET_MODE, !!(input.slack?.appToken ?? env.SLACK_APP_TOKEN)),
    },
    github: {
      reviewerLogin: (input.github?.reviewerLogin ?? env.HELM_GITHUB_REVIEWER_LOGIN)?.trim().toLowerCase(),
    },
  };
}
