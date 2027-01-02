/**
 * Which login a harness runs with: the computer's own, or the person's Helm Hub. Everything Helm starts asks here, so
 * the rule is the same for chats, internal requests and model lists.
 *
 * With the Hub, its address and the person's Hub key go into the environment of that one process (Codex also gets the
 * address as an argument, never the key). Nothing is written to `~/.claude`, `~/.codex` or `~/.gemini`.
 *
 * What `helm hub setup` or a Cloud Pod wrote there for terminals is the Hub's, not a login of the computer's own.
 */
import { HARNESS_LABEL, HUB_CHAT_HEADER, isHubKey, normalizeHubChatHeader, type AcpPreset, type HubAgentMode, type PodHarness } from "@helm/protocol";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolveHomeDir } from "../util/home-dir";
import { dirname, join } from "node:path";
import { beforeHubSetup, stripHelmChatHeaders, withoutHubExports } from "../hub/tool-config";
import { childEnv } from "../util/child-path";
import { errorMessage, type Logger } from "../util/log";
import { stripHelmSecretsEnv } from "./bare-session";
import type { AntigravityHubProxy } from "./antigravity-proxy";
import { ACP_ERRORS, AcpProcess, AcpRpcError, acp } from "./client";
import { LlmError } from "../llm/types";
import { codexSignedIn } from "./codex-app-server";
import { NATIVE_HARNESSES } from "./discover";
import { findExecutable, resolveAcpLaunch, type Env } from "./presets";

export type Harness = Exclude<AcpPreset, "custom">;
export type HubAgentType = "claude" | "codex" | "antigravity";

export { HARNESS_LABEL };

/** How a person installs or signs in to each local AI app on this computer. */
export const HARNESS_SETUP: Record<Harness, { signInCommand: string; installUrl: string }> = {
  "claude-acp": { signInCommand: "claude login", installUrl: "https://docs.anthropic.com/en/docs/claude-code/overview" },
  "codex-acp": { signInCommand: "codex login", installUrl: "https://github.com/openai/codex" },
  "antigravity-acp": { signInCommand: "agy auth login", installUrl: "https://antigravity.google" },
  "gemini-acp": { signInCommand: "gemini", installUrl: "https://github.com/google-gemini/gemini-cli" },
  opencode: { signInCommand: "opencode auth login", installUrl: "https://opencode.ai" },
};

/** A Hub provider this computer may use now, or why not in words for the chat. `unreachable`: the Hub said so earlier, but does not answer now. `absent`: it has none for this person. `at`: the one that is not ready. */
export type HubAgentProvider = { ready: true; url: string; apiKey: string; unreachable?: string } | { ready: false; message: string; absent?: true; at?: { url: string; apiKey: string } };

/** What the Hub client offers here. */
export interface HubAgents {
  /** `never` as well while no Hub is connected. */
  agentMode(): HubAgentMode;
  /** `undefined` when this pod is not connected to a Hub. `maxAgeMs`: how old the Hub's last answer may be. */
  agentProvider(type: HubAgentType, maxAgeMs: number): Promise<HubAgentProvider | undefined>;
}

export interface HarnessLaunchOptions {
  /** Helm thread id to send in `x-helm-chat` when talking to the connected Hub. */
  chatId?: string;
}

export interface HarnessLaunch {
  via: "own" | "hub";
  /** Names the login without its key. A harness session made with another login is not resumed. */
  login: string;
  /** The Hub key (in memory inside helmd only, never exposed to `agy` which receives a scoped loopback proxy token); a process started with an older one has to go. */
  key?: string;
  /** Chat id baked into this Hub launch (process env or loopback proxy grant), when per-chat. */
  chatId?: string;
  env: Env;
  /** Extra arguments. */
  args: string[];
  /** Release any per-launch resources (e.g. revoke the scoped Antigravity loopback proxy token) once the process exits or this launch is discarded. */
  release?: () => void;
}

/** Same login, key, and per-chat scope: a process started with one can go on serving the other. */
export const sameLaunch = (a: HarnessLaunch, b: HarnessLaunch): boolean => a.login === b.login && a.key === b.key && a.chatId === b.chatId;

/** Merge one header into Claude Code's newline-separated `ANTHROPIC_CUSTOM_HEADERS`, keeping the user's own lines. */
export function withAnthropicCustomHeader(existing: string | undefined, name: string, value: string): string {
  const target = name.toLowerCase();
  const kept = (existing ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => {
      if (!line) return false;
      const colon = line.indexOf(":");
      return colon < 0 || line.slice(0, colon).trim().toLowerCase() !== target;
    });
  kept.push(`${name}: ${value}`);
  return kept.join("\n");
}

/** Merge one header into Gemini CLI's comma-separated `GEMINI_CLI_CUSTOM_HEADERS`, keeping the user's own entries. */
export function withGeminiCustomHeader(existing: string | undefined, name: string, value: string): string {
  const target = name.toLowerCase();
  const kept = (existing ?? "")
    .split(/,(?=\s*[^,:]+:)/)
    .map((entry) => entry.trim())
    .filter((entry) => {
      if (!entry) return false;
      const colon = entry.indexOf(":");
      return colon < 0 || entry.slice(0, colon).trim().toLowerCase() !== target;
    });
  kept.push(`${name}: ${value}`);
  return kept.join(", ");
}

/** Hub provider type behind each harness. OpenCode has no provider here, so it only uses its own login. */
const HUB_TYPE: Partial<Record<Harness, HubAgentType>> = {
  "claude-acp": "claude",
  "codex-acp": "codex",
  "gemini-acp": "antigravity",
  "antigravity-acp": "antigravity",
};

/** Whether Helm Hub's AI accounts can back this harness directly. */
export const hubSupportsHarness = (harness: Harness): boolean => !!HUB_TYPE[harness];

/** Holds the Hub key in Codex's own environment. */
export const CODEX_HUB_TOKEN_ENV = "HELM_CODEX_HUB_TOKEN";
/**
 * Codex hands its whole environment to the commands the agent runs. This empties one variable there. Not with
 * `shell_environment_policy.exclude`: that would replace the list in the person's own config.
 */
export const hideFromCodexCommands = (name: string): string[] => ["-c", `shell_environment_policy.set.${name}=""`];

/** How long an answer about a login is reused: a working one rarely goes away, a missing one is often being fixed. */
const LOGIN_TTL_MS = { yes: 10 * 60_000, no: 30_000 };
/** Antigravity's probe starts `agy acp` with a new session: run at startup, when its sign-in files change, after a refusal, and otherwise at most once an hour. */
const ANTIGRAVITY_LOGIN_TTL_MS = 60 * 60_000;
/** A login the vendor refused is left alone this long, although the harness still calls itself signed in. */
const REFUSED_MS = 10 * 60_000;
/** Before a turn, the Hub's answer may be this old. */
const TURN_MAX_AGE_MS = 10_000;

/**
 * Strict harness-reported login/auth failures. Never matches bare `401` or `unauthorized` (which commonly appear
 * in downstream tool, webhook, or model output after a turn has already done work).
 */
const LOGIN_ERROR =
  /\bnot logged in\b|please run \/login|run `?claude login|run `?codex login|run `?agy auth login|run `?opencode auth login|needs you to sign in first|\bsign in first\b|please log out and sign in again|providerautherror|\blogin required\b|\bauthentication required\b|\bauthentication_error\b|\binvalid_grant\b|\bfailed to authenticate\b|\binvalid (x-)?api[- ]key\b|\bapi key (is )?(not valid|invalid|missing|required|not set)\b|\bno api key\b|\bmissing api key\b|\boauth token (has )?(expired|invalid|revoked)\b|\b(access |oauth )?token could not be refreshed\b|\b(invalid|expired|revoked) refresh token\b|\brefresh token (has )?(expired|invalid|revoked|failed)\b/i;

function hasStructuredAuthData(data: unknown): boolean {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  if (d.authRequired === true || d.auth_required === true) return true;
  if (typeof d.code === "string" && /^(AUTH_REQUIRED|UNAUTHENTICATED|INVALID_AUTH|LOGIN_REQUIRED)$/i.test(d.code)) return true;
  return false;
}

/**
 * Whether `error` is a harness- or LLM-provider-reported login failure (never arbitrary tool or model text).
 * `phase: "startup"` applies to pre-prompt `initialize` / `session/new` probes where ACP code `-32000` means `auth_required`.
 */
export function isLoginError(error: unknown, opts: { phase?: "startup" | "prompt" } = {}): boolean {
  if (error instanceof LlmError && error.status === 401) return true;
  if (error instanceof AcpRpcError) {
    if (error.code === 401 || hasStructuredAuthData(error.data)) return true;
    if (opts.phase === "startup" && error.code === ACP_ERRORS.authRequired) return true;
  }
  return LOGIN_ERROR.test(errorMessage(error));
}

/** A turn could not start because this computer has no working login for `harness` (and nothing was done yet). */
export class HarnessLoginError extends Error {
  constructor(readonly harness: Harness, message: string, readonly hubReason = false) {
    super(message);
    this.name = "HarnessLoginError";
  }
}

/** A turn failed after it had already answered or used a tool: it must not be run a second time. */
export class StartedWorkError extends Error {}

/** History made with another login that this one cannot read (Claude's signed thinking, OpenAI's encrypted reasoning). */
export const isForeignHistoryError = (message: string): boolean =>
  /invalid_encrypted_content|encrypted content .*(could not be|verified|decrypt)|invalid .{0,12}signature.{0,12} in .{0,4}thinking/i.test(message);

export interface HarnessAccessOptions {
  env: Env;
  clientVersion: string;
  logger: Pick<Logger, "info" | "debug">;
  hub?: HubAgents;
  /** Loopback proxy that gives each `agy` launch its own scoped token instead of the Hub key. */
  antigravityProxy?: Pick<AntigravityHubProxy, "issue" | "revokeAll">;
  /** Helm's folder, which has what CLIs were like before they were set up for the Hub. */
  dataDir?: string;
  /** The vendor refused a login of this computer: what it can run may have changed. */
  onRefused?: () => void;
  now?: () => number;
}

interface LoginCache {
  at: number;
  stamp?: string;
  /** Last definitive answer (`true`/`false`), preserved if a later probe times out (`undefined`). */
  known?: boolean;
  /** Re-probe on next check (e.g. right after a refusal). */
  force?: boolean;
  signedIn: Promise<boolean | undefined>;
}

export class HarnessAccess {
  private readonly logins = new Map<string, LoginCache>();
  private readonly refusedUntil = new Map<Harness, number>();
  private readonly now: () => number;
  private known: PodHarness[] = [];
  private refreshing?: Promise<PodHarness[]>;
  private settingsDir?: string;

  constructor(private readonly opts: HarnessAccessOptions) {
    this.now = opts.now ?? (() => Date.now());
  }

  /** The login for the next turn. Throws in plain words when neither this computer nor the Hub can run it. */
  async launch(harness: AcpPreset | undefined, opts: HarnessLaunchOptions = {}): Promise<HarnessLaunch> {
    const own = this.own(harness);
    const type = harness && harness !== "custom" ? HUB_TYPE[harness] : undefined;
    const mode = this.mode();
    if (!type || mode === "never") return own;
    const h = harness as Harness;
    const refused = (this.refusedUntil.get(h) ?? 0) > this.now();
    if (mode === "own_first" && !refused && await this.signedIn(h)) return own;
    const provider = await this.opts.hub!.agentProvider(type, TURN_MAX_AGE_MS);
    if (!provider) return own;
    if (provider.ready) return this.viaHub(h, type, provider, opts);
    if (await this.signedIn(h)) return own;
    throw new HarnessLoginError(h, provider.message, true);
  }

  /** True while a recently refused own login for `harness` is on cooldown. */
  isRefused(harness: Harness): boolean {
    return (this.refusedUntil.get(harness) ?? 0) > this.now();
  }

  /** Record that `harness` has no working login on this computer right now. */
  markRefused(harness: Harness): void {
    this.refusedUntil.set(harness, this.now() + REFUSED_MS);
    this.invalidateLogin(harness);
    this.opts.onRefused?.();
  }

  private invalidateLogin(harness: Harness): void {
    for (const [key, entry] of this.logins) {
      if (key.startsWith(`${harness} `)) entry.force = true;
    }
  }

  /**
   * The same choice for whoever types `claude` or `codex` in a terminal of a Cloud Pod, where the CLI goes by its own
   * settings. `own`: it needs nothing from the Hub. `undefined`: that is not known now.
   */
  async forTerminal(harness: "claude-acp" | "codex-acp"): Promise<"own" | HubAgentProvider | undefined> {
    const mode = this.mode();
    if (mode === "never") return "own";
    const own = this.stillRefused(harness) ? false : await this.login(harness);
    if (mode === "own_first" && own !== false) return own && "own";
    const provider = await this.opts.hub!.agentProvider(HUB_TYPE[harness]!, TURN_MAX_AGE_MS);
    return provider?.ready || (provider && !provider.absent && !own) ? provider : "own";
  }

  /** The login the vendor refused is still the one that is there. Nobody in a terminal would notice a second try. */
  private stillRefused(harness: "claude-acp" | "codex-acp"): boolean {
    const until = this.refusedUntil.get(harness);
    if (until === undefined) return false;
    try {
      const changed = statSync(join(resolveHomeDir(this.opts.env), harness === "claude-acp" ? ".claude/.credentials.json" : ".codex/auth.json")).mtimeMs;
      return changed <= until - REFUSED_MS;
    } catch {
      return true;
    }
  }

  /** The vendor refused the computer's own login: use the Hub for a while. Returns the Hub launch, if there is one. */
  async afterRefusedLogin(harness: Harness, launch: HarnessLaunch, opts: HarnessLaunchOptions = {}): Promise<HarnessLaunch | undefined> {
    if (launch.via !== "own") return undefined;
    this.refusedUntil.set(harness, this.now() + REFUSED_MS);
    this.invalidateLogin(harness);
    // Without the Hub, the harness's own words say best what to do.
    const next = await this.launch(harness, opts).catch(() => undefined);
    this.opts.onRefused?.();
    if (next?.via !== "hub") return undefined;
    this.opts.logger.info("own login refused; using Helm Hub", { area: "harness", harness });
    return next;
  }

  /** A Hub turn failed before doing any work: ask the Hub again, and switch if another login is ready now. */
  async afterHubFailure(harness: Harness, launch: HarnessLaunch, opts: HarnessLaunchOptions = {}): Promise<HarnessLaunch | undefined> {
    if (launch.via !== "hub") return undefined;
    const type = HUB_TYPE[harness];
    if (!type || !this.opts.hub) return undefined;
    await this.opts.hub.agentProvider(type, 0);
    const next = await this.launch(harness, { chatId: opts.chatId ?? launch.chatId }).catch(() => undefined);
    if (!next || sameLaunch(next, launch)) return undefined;
    this.opts.logger.info("Hub provider failed; switching login", { area: "harness", harness, from: launch.login, to: next.login });
    return next;
  }

  /** The error to show for a failed turn: a typed `HarnessLoginError` when login failed before work began, the Hub's reason when the Hub stopped it, else the harness's own. */
  async explain(harness: AcpPreset | undefined, launch: HarnessLaunch, error: unknown, opts: { started?: boolean } = {}): Promise<Error> {
    const own = error instanceof Error ? error : new Error(String(error));
    const h = harness && harness !== "custom" ? harness : undefined;
    const type = h ? HUB_TYPE[h] : undefined;
    if (launch.via === "hub" && type) {
      const provider = await this.opts.hub?.agentProvider(type, 0);
      const reason = provider?.ready ? provider.unreachable : provider?.message;
      if (reason) return opts.started ? new Error(reason) : new HarnessLoginError(h!, reason, true);
      return own;
    }
    if (!opts.started && h && isLoginError(error)) {
      return new HarnessLoginError(h, own.message, false);
    }
    return own;
  }

  /** Harnesses this pod can run now, from the last `refresh`. */
  list(): PodHarness[] {
    return this.known;
  }

  /** Look again at what is installed, signed in and served by the Hub. */
  refresh(): Promise<PodHarness[]> {
    return (this.refreshing ??= this.look().finally(() => (this.refreshing = undefined)));
  }

  private async look(): Promise<PodHarness[]> {
    const harnesses = Object.keys({ "claude-acp": 1, "codex-acp": 1, "gemini-acp": 1, "antigravity-acp": 1, opencode: 1 } satisfies Record<Harness, 1>) as Harness[];
    const found = await Promise.all(harnesses.map(async (preset): Promise<PodHarness | undefined> => {
      if (!this.installed(preset)) return undefined;
      try {
        const launch = await this.launch(preset);
        const { via } = launch;
        launch.release?.();
        if (via === "hub") return { preset, via };
        if (await this.signedIn(preset, false) && (this.refusedUntil.get(preset) ?? 0) <= this.now()) return { preset, via };
        // If an own-login probe could not answer (e.g. timed out on startup), still accept a ready Hub provider.
        const type = HUB_TYPE[preset];
        if (type && this.mode() !== "never" && (await this.opts.hub!.agentProvider(type, TURN_MAX_AGE_MS))?.ready) return { preset, via: "hub" };
        return undefined;
      } catch {
        return undefined;
      }
    }));
    return (this.known = found.filter((h) => h !== undefined));
  }

  /** Whether the CLI for `preset` is found on this computer. */
  isInstalled(preset: Harness): boolean {
    return this.installed(preset);
  }

  private installed(preset: Harness): boolean {
    const native = NATIVE_HARNESSES[preset];
    if (native && findExecutable(native.command, this.opts.env)) return true;
    try {
      return !!findExecutable(resolveAcpLaunch({ provider: "acp", model: "default", acpPreset: preset } as Parameters<typeof resolveAcpLaunch>[0], this.opts.env).command, this.opts.env);
    } catch {
      return false;
    }
  }

  /** The computer has a login of its own. `unknown`: what to answer when the harness cannot say. */
  private async signedIn(harness: Harness, unknown = true): Promise<boolean> {
    return (await this.login(harness)) ?? unknown;
  }

  private async login(harness: Harness): Promise<boolean | undefined> {
    // What the Hub wrote counts while this computer is not to use it from here.
    const key = `${harness} ${this.mode() === "never"}`;
    const hit = this.logins.get(key);
    const stamp = harness === "antigravity-acp" ? antigravityAuthStamp(this.opts.env) : undefined;
    const prev = hit ? await hit.signedIn : undefined;
    const ttl = harness === "antigravity-acp"
      ? ANTIGRAVITY_LOGIN_TTL_MS
      : prev === false ? LOGIN_TTL_MS.no : LOGIN_TTL_MS.yes;
    const needsProbe = !hit || !!hit.force || (stamp !== undefined && stamp !== hit.stamp) || this.now() - hit.at >= ttl;
    if (needsProbe) {
      const priorKnown = hit?.known;
      const entry: LoginCache = {
        at: this.now(),
        stamp,
        known: priorKnown,
        force: false,
        signedIn: this.probe(harness).catch((e) => {
          this.opts.logger.debug("login check failed", { area: "harness", harness, error: errorMessage(e) });
          return undefined;
        }).then((result) => {
          if (result !== undefined) {
            entry.known = result;
            return result;
          }
          // Probe gave no answer (e.g. timeout on a busy computer): keep what was known before.
          return entry.known;
        }),
      };
      this.logins.set(key, entry);
      return entry.signedIn;
    }
    return hit.signedIn;
  }

  /** Ask the harness itself whether it is signed in; `undefined` when it cannot say. */
  private async probe(harness: Harness): Promise<boolean | undefined> {
    const { env, args } = this.own(harness);
    const home = resolveHomeDir(env);
    switch (harness) {
      case "claude-acp": {
        const claude = findExecutable("claude", env);
        return claude && claudeSignedIn(claude.path, env, args);
      }
      case "codex-acp": {
        const codex = findExecutable("codex", env);
        if (!codex) return undefined;
        return codexSignedIn({ command: codex.path, env, args, clientVersion: this.opts.clientVersion });
      }
      case "gemini-acp":
        return !!(env.GEMINI_API_KEY || env.GOOGLE_API_KEY) || existsSync(join(home, ".gemini", "oauth_creds.json"));
      case "opencode":
        return opencodeSignedIn(env, home);
      case "antigravity-acp": {
        const agy = findExecutable("agy", env);
        if (!agy) return undefined;
        return acpSignedIn({ command: agy.path, args: ["acp", ...args], env, clientVersion: this.opts.clientVersion });
      }
    }
  }

  private mode(): HubAgentMode {
    return this.opts.hub?.agentMode() ?? "never";
  }

  /** The computer's own login, also where a CLI's settings name the Hub. */
  private own(harness?: AcpPreset): HarnessLaunch {
    const launch: HarnessLaunch = { via: "own", login: "own", env: stripHelmChatHeaders(stripHelmSecretsEnv(this.opts.env)), args: [] };
    if (!harness || harness === "custom" || !HUB_TYPE[harness] || this.mode() === "never") return launch;
    launch.env = withoutHubExports(launch.env);
    if ((harness === "gemini-acp" || harness === "antigravity-acp") && launch.env.GEMINI_API_KEY && isHubKey(launch.env.GEMINI_API_KEY)) {
      delete launch.env.GEMINI_API_KEY;
    }
    const before = beforeHubSetup({ env: { ...this.opts.env, ...(this.opts.dataDir && { HELM_DATA_DIR: this.opts.dataDir }) } });
    // In a file, because it can have a key. `CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST` would hide the person's own login too.
    if (harness === "claude-acp" && before.claude) {
      // Preserve a real vendor key from the environment (Hub exports were already stripped above).
      const claudeEnv = Object.fromEntries(Object.entries(before.claude).map(([name, val]) => [
        name,
        val || (launch.env[name] && !isHubKey(launch.env[name]) ? launch.env[name] : ""),
      ]));
      launch.args = ["--settings", this.settingsFile("claude.json", { env: claudeEnv })];
    }
    if (harness === "codex-acp" && before.codex) launch.args = ["-c", `model_provider=${JSON.stringify(before.codex)}`];
    return launch;
  }

  private viaHub(
    harness: Harness,
    type: HubAgentType,
    { url, apiKey }: Extract<HubAgentProvider, { ready: true }>,
    opts: HarnessLaunchOptions = {},
  ): HarnessLaunch {
    const env = stripHelmChatHeaders(scrubHubKeyFromEnv(stripHelmSecretsEnv(this.opts.env), apiKey));
    const chat = normalizeHubChatHeader(opts.chatId);
    const launch: HarnessLaunch = { via: "hub", login: `hub:${url}`, key: apiKey, ...(chat ? { chatId: chat } : {}), env, args: [] };
    switch (type) {
      case "claude":
        for (const name of ["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY"]) delete env[name];
        env.ANTHROPIC_BASE_URL = url;
        env.ANTHROPIC_AUTH_TOKEN = apiKey;
        // Otherwise an `env` block in the person's own settings.json wins, and could send the Hub key somewhere else.
        env.CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST = "1";
        if (chat) env.ANTHROPIC_CUSTOM_HEADERS = withAnthropicCustomHeader(env.ANTHROPIC_CUSTOM_HEADERS, HUB_CHAT_HEADER, chat);
        return launch;
      case "codex": {
        env[CODEX_HUB_TOKEN_ENV] = apiKey;
        const headersPart = chat ? `,http_headers={${JSON.stringify(HUB_CHAT_HEADER)}=${JSON.stringify(chat)}}` : "";
        launch.args = [
          ...hideFromCodexCommands(CODEX_HUB_TOKEN_ENV),
          "-c", 'model_provider="helm_hub"',
          "-c", `model_providers.helm_hub={name="Helm Hub",base_url=${JSON.stringify(`${url}/v1`)},env_key="${CODEX_HUB_TOKEN_ENV}",wire_api="responses"${headersPart}}`,
        ];
        return launch;
      }
      case "antigravity":
        for (const name of ["GOOGLE_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_GENAI_USE_GCA", "AGY_ADC_AUTH"]) delete env[name];
        if (harness === "antigravity-acp") {
          if (!this.opts.antigravityProxy) {
            throw new Error("Antigravity Hub proxy is not configured");
          }
          const grant = this.opts.antigravityProxy.issue(url, apiKey, chat ? { chatId: chat } : undefined);
          env.GOOGLE_GEMINI_BASE_URL = grant.baseUrl;
          env.GEMINI_API_KEY = grant.token;
          launch.args = ["--gemini-dir", this.antigravityHubDir()];
          return { ...launch, release: grant.revoke };
        }
        env.GOOGLE_GEMINI_BASE_URL = url;
        env.GEMINI_API_KEY = apiKey;
        if (chat) env.GEMINI_CLI_CUSTOM_HEADERS = withGeminiCustomHeader(env.GEMINI_CLI_CUSTOM_HEADERS, HUB_CHAT_HEADER, chat);
        env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH ??= join(dirname(geminiSystemSettings(env)), "system-defaults.json");
        env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = this.geminiHubSettings(env);
        return launch;
    }
  }

  /**
   * Private `--gemini-dir` for `agy acp` when running through Helm Hub: `agy` requires `modelProvider: "gemini"`
   * in `settings.json` to read `GEMINI_API_KEY` + `GOOGLE_GEMINI_BASE_URL`, and `agy acp` has no `--settings` flag.
   * Kept in Helm's data folder (or temporary settings dir) so `$HOME/.gemini` is untouched. The key is never written here.
   */
  private antigravityHubDir(): string {
    const dir = join(this.opts.dataDir ?? this.ensureSettingsDir(), "antigravity-hub");
    const cliDir = join(dir, "antigravity-cli");
    mkdirSync(cliDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(cliDir, "settings.json"), JSON.stringify({ modelProvider: "gemini" }), { mode: 0o600 });
    return dir;
  }

  /**
   * The computer's system settings for Gemini CLI plus what the Hub needs: once somebody signed in with Google, the
   * person's own settings name that login, and it wins over the address and key in the environment. Only system
   * settings go above them. The key itself is not in the file.
   */
  private geminiHubSettings(env: Env): string {
    let system: Record<string, any> = {};
    try {
      system = Bun.JSONC.parse(readFileSync(geminiSystemSettings(env), "utf8")) as Record<string, any>;
    } catch {
      // Most computers have none.
    }
    const redaction = system.security?.environmentVariableRedaction;
    const blockedVars = ["GEMINI_API_KEY", "GEMINI_CLI_CUSTOM_HEADERS"];
    const allowedBase: string[] = redaction?.enabled && Array.isArray(redaction.allowed)
      ? redaction.allowed
      : Object.keys(env);
    const settings = {
      ...system,
      security: {
        ...system.security,
        auth: { ...system.security?.auth, selectedType: "gemini-api-key" },
        // Commands of the agent get everything but the key and our chat header. Gemini CLI on its own would hold back
        // other tokens too, and passes GEMINI_CLI_* through unless explicitly blocked.
        environmentVariableRedaction: {
          ...(redaction?.enabled ? redaction : { enabled: true }),
          allowed: allowedBase.filter((name) => !blockedVars.includes(name)),
          blocked: [...new Set([...(redaction?.blocked ?? []), ...blockedVars])],
        },
      },
    };
    return this.settingsFile("gemini.json", settings);
  }

  private ensureSettingsDir(): string {
    // The system may tidy up its temporary directory while Helm runs.
    if (!this.settingsDir || !existsSync(this.settingsDir)) this.settingsDir = mkdtempSync(join(tmpdir(), "helm-harness-"));
    return this.settingsDir;
  }

  private settingsFile(name: string, settings: object): string {
    const file = join(this.ensureSettingsDir(), name);
    writeFileSync(file, JSON.stringify(settings), { mode: 0o600 });
    return file;
  }

  stop(): void {
    this.opts.antigravityProxy?.revokeAll();
    if (this.settingsDir) rmSync(this.settingsDir, { recursive: true, force: true });
    this.settingsDir = undefined;
  }
}

function geminiSystemSettings(env: Env): string {
  return env.GEMINI_CLI_SYSTEM_SETTINGS_PATH || (process.platform === "darwin" ? "/Library/Application Support/GeminiCli/settings.json" : "/etc/gemini-cli/settings.json");
}

/** Decode valid `%XX` sequences without failing on stray `%` characters. */
function safeUrlDecode(value: string): string {
  return value.replace(/(?:%[0-9a-fA-F]{2})+/g, (seq) => {
    try {
      return decodeURIComponent(seq);
    } catch {
      return seq;
    }
  });
}

function decodeBase64Candidate(token: string): string | undefined {
  const normalized = token.replace(/-/g, "+").replace(/_/g, "/");
  if (normalized.length < 8 || normalized.length % 4 === 1) return undefined;
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  try {
    return Buffer.from(padded, "base64").toString("utf8");
  } catch {
    return undefined;
  }
}

function containsEncodedSecret(value: string, needle: string, b64Needle: string, b64UrlNeedle: string, pctNeedleLower: string): boolean {
  if (value.includes(needle)) return true;
  if (pctNeedleLower && value.toLowerCase().includes(pctNeedleLower)) return true;
  if (b64Needle.length >= 8 && value.includes(b64Needle)) return true;
  if (b64UrlNeedle.length >= 8 && value.includes(b64UrlNeedle)) return true;

  // Check URL-decoded forms (up to 2 passes for double-encoding).
  const decoded1 = safeUrlDecode(value);
  const decoded2 = decoded1 === value ? decoded1 : safeUrlDecode(decoded1);
  for (const variant of [decoded1, decoded2, decoded1.replace(/\+/g, " ")]) {
    if (variant !== value && variant.includes(needle)) return true;
  }

  // Decode embedded base64/base64url tokens (catches HTTP Basic auth like `Basic base64("user:" + key)` at any mod-3 alignment, `data:...;base64,...`, etc.).
  const sources = decoded2 === value ? [value] : [value, decoded1, decoded2];
  const tokenRe = /[A-Za-z0-9+/_-]{8,}={0,2}/g;
  for (const src of sources) {
    tokenRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(src))) {
      const tok = m[0];
      const decoded = decodeBase64Candidate(tok);
      if (decoded && decoded.includes(needle)) return true;
      // Also check `/`-separated segments in URLs like `https://host/path/<base64>`.
      if (tok.includes("/")) {
        for (const seg of tok.split("/")) {
          const segDecoded = decodeBase64Candidate(seg);
          if (segDecoded && segDecoded.includes(needle)) return true;
        }
      }
    }
  }
  return false;
}

/**
 * Drop every environment variable (except `keepName`, if any) whose value contains `apiKey`
 * anywhere — raw, URL-encoded, or base64/base64url-encoded (including embedded Basic auth).
 */
export function scrubHubKeyFromEnv(env: Env, apiKey: string, keepName?: string): Env {
  const needle = apiKey.trim();
  if (!needle) return env;
  const b64Needle = Buffer.from(needle, "utf8").toString("base64").replace(/=+$/, "");
  const b64UrlNeedle = Buffer.from(needle, "utf8").toString("base64url");
  const pctNeedleLower = encodeURIComponent(needle).toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k === keepName || typeof v !== "string" || !v) continue;
    if (containsEncodedSecret(v, needle, b64Needle, b64UrlNeedle, pctNeedleLower)) {
      delete env[k];
    }
  }
  return env;
}

/** `claude auth status` prints JSON and exits with 1 when signed out. Versions without the command say nothing useful. */
function claudeSignedIn(path: string, env: Env, args: string[]): Promise<boolean | undefined> {
  return new Promise((resolve) => {
    const child = execFile(path, [...args, "auth", "status"], { env: childEnv(env, path), encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" }, (_err, stdout) => {
      try {
        const { loggedIn } = JSON.parse(stdout) as { loggedIn?: unknown };
        resolve(typeof loggedIn === "boolean" ? loggedIn : undefined);
      } catch {
        resolve(undefined);
      }
    });
    child.stdin?.end();
  });
}

const OPENCODE_KEY_ENVS = ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY", "OPENROUTER_API_KEY"] as const;

/** OpenCode has either a non-empty `auth.json` or a real provider API key in the environment. */
function opencodeSignedIn(env: Env, home: string): boolean {
  const file = join(env.XDG_DATA_HOME || join(home, ".local", "share"), "opencode", "auth.json");
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed as Record<string, unknown>).length > 0) return true;
    } catch {
      // ignore malformed auth file
    }
  }
  return OPENCODE_KEY_ENVS.some((name) => {
    const value = env[name]?.trim();
    return !!value && !isHubKey(value);
  });
}

/** Fingerprint of Antigravity's sign-in / config files so changes trigger an immediate re-probe without polling `agy acp`. */
export function antigravityAuthStamp(env: Env): string {
  const home = resolveHomeDir(env);
  const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
  const paths = [
    join(home, ".gemini", "antigravity-cli", "settings.json"),
    join(home, ".gemini", "antigravity-cli"),
    join(home, ".gemini", "antigravity"),
    join(home, ".gemini", "oauth_creds.json"),
    join(home, ".antigravity"),
    join(xdg, "antigravity"),
    join(home, "Library", "Application Support", "Antigravity", "User", "globalStorage", "state.vscdb"),
    join(home, "Library", "Application Support", "Antigravity"),
  ];
  const files = paths.map((p) => {
    try {
      const s = statSync(p);
      return `${s.mtimeMs}:${s.size}`;
    } catch {
      return "";
    }
  });
  return `${files.join("|")}|${Number(!!env.GEMINI_API_KEY)}|${Number(!!env.GOOGLE_API_KEY)}|${env.GOOGLE_GEMINI_BASE_URL ?? ""}`;
}

/** Probe an ACP harness (`agy acp`) with `initialize` + `session/new` to learn whether it is signed in; `undefined` when it cannot say. */
async function acpSignedIn(opts: { command: string; args: string[]; env: Env; clientVersion: string; timeoutMs?: number }): Promise<boolean | undefined> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const cwd = tmpdir();
  const proc = new AcpProcess({
    command: opts.command,
    args: opts.args,
    cwd,
    env: opts.env,
    handlers: {
      request: async (method) => {
        throw new AcpRpcError(ACP_ERRORS.methodNotFound, `Helm's sign-in probe handles no requests (${method})`);
      },
      notification: () => {},
    },
  });
  try {
    await acp.initialize(proc, opts.clientVersion, timeoutMs);
    const res = await acp.newSession(proc, cwd, [], timeoutMs);
    return !!res?.sessionId;
  } catch (e) {
    if (isLoginError(e, { phase: "startup" })) return false;
    return undefined;
  } finally {
    proc.kill();
  }
}
