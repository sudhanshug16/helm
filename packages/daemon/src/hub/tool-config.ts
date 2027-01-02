import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { resolveHomeDir as resolveEnvHomeDir } from "../util/home-dir";
import { delimiter, dirname, join } from "node:path";
import type { HarnessAccess, HubAgents } from "../acp/access";

export type CodingTool = "claude" | "codex" | "antigravity" | "openai";
export type DetectableCodingTool = Exclude<CodingTool, "openai">;
export type HubProviderType = "claude" | "codex" | "antigravity" | "openai_compatible";

export interface ToolConfigOptions {
  homeDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  which?: (cmd: string) => string | null;
}

export interface DetectedTool {
  tool: DetectableCodingTool;
  binary: string;
  installed: boolean;
  path?: string;
  configured: boolean;
  configuredUrl?: string;
  configuredSlug?: string;
  note?: string;
}

export interface PlannedAction {
  file: string;
  action: "create" | "update" | "remove-section" | "restore" | "none";
  summary: string;
  preview?: string;
}

export interface ToolSetupInput extends ToolConfigOptions {
  hubUrl: string;
  slug: string;
  apiKey: string;
  /** Write shell exports to ~/.zshrc, ~/.bashrc, or fish config when supported (default: true). */
  writeShell?: boolean;
  /** The shell profile to write to, when it is not that of the current shell. */
  shellProfile?: string;
  /** Return planned actions without writing any files. */
  dryRun?: boolean;
  /** Optional custom model name for Antigravity (defaults to gemini-2.5-pro). */
  model?: string;
}

export interface ToolSetupResult {
  tool: CodingTool;
  providerSlug: string;
  providerUrl: string;
  dryRun: boolean;
  actions: PlannedAction[];
  warnings: string[];
  shellExports?: string[];
  shellProfile?: string;
  shellNeedsReload?: boolean;
}

export interface ToolUnsetupInput extends ToolConfigOptions {
  /** Claude Code goes on without its first-start questions, which would ask somebody who just signed in to do so again. */
  keepOnboarding?: boolean;
  dryRun?: boolean;
}

export interface ToolUnsetupResult {
  tool: CodingTool;
  dryRun: boolean;
  changed: boolean;
  actions: PlannedAction[];
  warnings: string[];
}

interface ClaudeToolState {
  providerSlug: string;
  providerUrl: string;
  updatedAt: string;
  previousEnv: Record<string, string | null>;
  hadEnvObject: boolean;
  createdSettingsFile: boolean;
  previousOnboarding?: boolean | null;
  createdClaudeJson?: boolean;
}

interface CodexToolState {
  providerSlug: string;
  providerUrl: string;
  updatedAt: string;
  previousModelProvider: string | null;
  createdConfigFile: boolean;
}

interface AntigravityToolState {
  providerSlug: string;
  providerUrl: string;
  updatedAt: string;
  previousModelProvider: string | null;
  customModelName?: string;
  createdSettingsFile: boolean;
  shellProfile?: string;
}

interface OpenAiToolState {
  providerSlug: string;
  providerUrl: string;
  updatedAt: string;
  shellProfile?: string;
}

export interface CliToolsState {
  version: 1;
  tools: {
    claude?: ClaudeToolState;
    codex?: CodexToolState;
    antigravity?: AntigravityToolState;
    openai?: OpenAiToolState;
  };
}

const HELM_BLOCK_START = "# >>> helm-hub >>>";
const HELM_BLOCK_END = "# <<< helm-hub <<<";
const HELM_OPENAI_BLOCK_START = "# >>> helm-hub-openai >>>";
const HELM_OPENAI_BLOCK_END = "# <<< helm-hub-openai <<<";
const CLAUDE_MANAGED_ENV_KEYS = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"] as const;

export function normalizeHubUrl(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function normalizeToolName(raw: string): CodingTool | "all" | null {
  const value = raw.trim().toLowerCase();
  if (value === "all") return "all";
  if (value === "claude" || value === "claude-code") return "claude";
  if (value === "codex" || value === "codex-cli") return "codex";
  if (value === "antigravity" || value === "agy") return "antigravity";
  if (value === "openai" || value === "openai_compatible" || value === "openai-compatible") return "openai";
  return null;
}

export function maskSecret(value: string): string {
  if (!value) return "";
  if (value.length <= 8) return "****";
  return `${value.slice(0, 5)}...${value.slice(-4)}`;
}

function resolveHomeDir(opts: ToolConfigOptions): string {
  return opts.homeDir ?? resolveEnvHomeDir(opts.env);
}

function resolveEnv(opts: ToolConfigOptions): Record<string, string | undefined> {
  return opts.env ?? process.env;
}

export function cliToolsStatePath(opts: ToolConfigOptions = {}): string {
  const home = resolveHomeDir(opts);
  const dataDir = opts.env?.HELM_DATA_DIR ?? join(home, ".helm");
  return join(dataDir, "cli-tools-state.json");
}

/** Keeps what the file had: its mode, unless `mode` says another, and the link that a shell profile often is. */
function writeAtomic(path: string, content: string, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const file = existsSync(path) ? realpathSync(path) : path;
  mode ??= existsSync(file) ? statSync(file).mode & 0o777 : undefined;
  const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, content, mode !== undefined ? { mode } : undefined);
    if (mode !== undefined) {
      try {
        chmodSync(tmp, mode);
      } catch {
        // best effort on platforms without POSIX modes
      }
    }
    renameSync(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

export function loadCliToolsState(opts: ToolConfigOptions = {}): CliToolsState {
  const file = cliToolsStatePath(opts);
  if (!existsSync(file)) return { version: 1, tools: {} };
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<CliToolsState> | null;
    if (parsed && typeof parsed === "object" && parsed.tools && typeof parsed.tools === "object") {
      return { version: 1, tools: { ...parsed.tools } };
    }
  } catch {
    // ignore damaged state file and start clean
  }
  return { version: 1, tools: {} };
}

function saveCliToolsState(state: CliToolsState, opts: ToolConfigOptions = {}): void {
  const file = cliToolsStatePath(opts);
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeAtomic(file, `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

function readJsonObject(file: string): { exists: boolean; data: Record<string, unknown> } {
  if (!existsSync(file)) return { exists: false, data: {} };
  const raw = readFileSync(file, "utf8").trim();
  if (!raw) return { exists: true, data: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${file}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${file}`);
  }
  return { exists: true, data: parsed as Record<string, unknown> };
}

function extractSlugFromHubPath(url: string | undefined): string | undefined {
  if (!url) return undefined;
  const match = url.match(/\/p\/([a-z0-9][a-z0-9_-]{0,63})(?:\/|$|\?|#)/i);
  return match?.[1];
}

function isExecutableFile(file: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(file);
    if (!st.isFile()) return false;
    if (platform === "win32") return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function findBinary(bin: string, opts: ToolConfigOptions): string | null {
  if (opts.which) return opts.which(bin);
  const env = resolveEnv(opts);
  const platform = opts.platform ?? process.platform;
  const home = resolveHomeDir(opts);
  const names = platform === "win32" ? [bin, `${bin}.exe`, `${bin}.cmd`, `${bin}.bat`] : [bin];
  const pathDirs = (env.PATH ?? "").split(delimiter).filter(Boolean);
  const homeDirs = [
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".antigravity", "bin"),
  ];
  // Only scan global system paths when env was not explicitly injected by a test harness.
  const systemDirs = opts.env ? [] : platform === "darwin" ? ["/opt/homebrew/bin", "/usr/local/bin"] : ["/usr/local/bin"];
  const dirs = [...new Set([...pathDirs, ...homeDirs, ...systemDirs])];
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function inspectClaudeConfig(home: string, state: CliToolsState): { configured: boolean; url?: string; slug?: string } {
  const file = join(home, ".claude", "settings.json");
  if (existsSync(file)) {
    try {
      const { data } = readJsonObject(file);
      const env = data.env && typeof data.env === "object" && !Array.isArray(data.env) ? (data.env as Record<string, unknown>) : undefined;
      const baseUrl = typeof env?.ANTHROPIC_BASE_URL === "string" ? env.ANTHROPIC_BASE_URL : undefined;
      const slug = extractSlugFromHubPath(baseUrl);
      if (baseUrl && (slug || state.tools.claude?.providerUrl === baseUrl)) {
        return { configured: true, url: baseUrl, slug: slug ?? state.tools.claude?.providerSlug };
      }
    } catch {
      // ignore parse errors during status inspection
    }
  }
  return { configured: false };
}

function inspectCodexConfig(home: string, state: CliToolsState): { configured: boolean; url?: string; slug?: string } {
  const file = join(home, ".codex", "config.toml");
  if (existsSync(file)) {
    try {
      const content = readFileSync(file, "utf8");
      const top = extractTopLevelModelProvider(content);
      const baseUrlMatch = content.match(/\[model_providers\.helm\][\s\S]*?^\s*base_url\s*=\s*"([^"]+)"/m);
      const baseUrl = baseUrlMatch?.[1];
      if (top === "helm" && baseUrl) {
        return {
          configured: true,
          url: baseUrl,
          slug: extractSlugFromHubPath(baseUrl) ?? state.tools.codex?.providerSlug,
        };
      }
    } catch {
      // ignore read errors during status inspection
    }
  }
  return { configured: false };
}

function inspectAntigravityConfig(
  home: string,
  state: CliToolsState,
  env: Record<string, string | undefined>,
  opts: ToolConfigOptions,
): { configured: boolean; url?: string; slug?: string; note?: string } {
  const file = join(home, ".gemini", "antigravity-cli", "settings.json");
  if (existsSync(file)) {
    try {
      const { data } = readJsonObject(file);
      if (data.modelProvider === "gemini") {
        const missingEnv = !env.GEMINI_API_KEY?.trim() || !env.GOOGLE_GEMINI_BASE_URL?.trim();
        const profile = state.tools.antigravity?.shellProfile ?? detectShellProfile(opts);
        const displayProfile = formatShellProfilePath(profile, home);
        const note = missingEnv
          ? `env not loaded in this shell — run 'source ${displayProfile}'`
          : undefined;
        if (state.tools.antigravity) {
          return {
            configured: true,
            url: state.tools.antigravity.providerUrl,
            slug: state.tools.antigravity.providerSlug,
            ...(note ? { note } : {}),
          };
        }
        const envBase = env.GOOGLE_GEMINI_BASE_URL?.trim();
        const envSlug = extractSlugFromHubPath(envBase);
        if (envBase && envSlug) {
          return { configured: true, url: envBase, slug: envSlug, ...(note ? { note } : {}) };
        }
        // Legacy v0.1.122–v0.1.125 fallback before customModelsConfig was removed.
        const cfg = data.customModelsConfig as { customModels?: unknown } | undefined;
        const models = Array.isArray(cfg?.customModels) ? cfg.customModels : [];
        for (const item of models) {
          if (!item || typeof item !== "object") continue;
          const modelName = (item as Record<string, unknown>).modelName;
          if (typeof modelName !== "string" || !modelName.startsWith("gemini-api://")) continue;
          const rawUrl = modelName.slice("gemini-api://".length);
          const slug = extractSlugFromHubPath(rawUrl);
          if (slug) {
            const providerUrl = rawUrl.replace(/\/models\/[^/?#]+$/, "");
            return { configured: true, url: providerUrl, slug, ...(note ? { note } : {}) };
          }
        }
      }
    } catch {
      // ignore parse errors during status inspection
    }
  }
  return { configured: false };
}

/** Detect installed local coding CLIs (`claude`, `codex`, `agy`) and whether they point to Helm Hub. */
export function detectInstalledTools(opts: ToolConfigOptions = {}): DetectedTool[] {
  const home = resolveHomeDir(opts);
  const env = resolveEnv(opts);
  const state = loadCliToolsState(opts);
  const specs: Array<{
    tool: DetectableCodingTool;
    binary: string;
    inspect: () => { configured: boolean; url?: string; slug?: string; note?: string };
  }> = [
    { tool: "claude", binary: "claude", inspect: () => inspectClaudeConfig(home, state) },
    { tool: "codex", binary: "codex", inspect: () => inspectCodexConfig(home, state) },
    { tool: "antigravity", binary: "agy", inspect: () => inspectAntigravityConfig(home, state, env, opts) },
  ];
  return specs.map(({ tool, binary, inspect }) => {
    const binPath = findBinary(binary, opts);
    const status = inspect();
    return {
      tool,
      binary,
      installed: !!binPath,
      ...(binPath ? { path: binPath } : {}),
      configured: status.configured,
      ...(status.url ? { configuredUrl: status.url } : {}),
      ...(status.slug ? { configuredSlug: status.slug } : {}),
      ...(status.note ? { note: status.note } : {}),
    };
  });
}

/* ----------------------------- Shell Profiles ----------------------------- */

function shellDoubleQuote(value: string): string {
  return `"${value.replace(/([\\"$`])/g, "\\$1")}"`;
}

function isFishProfile(profile: string): boolean {
  return profile.endsWith(".fish");
}

function formatShellExport(profile: string, name: string, value: string): string {
  if (isFishProfile(profile)) {
    return `set -gx ${name} ${shellDoubleQuote(value)}`;
  }
  return `export ${name}=${shellDoubleQuote(value)}`;
}

export function formatShellProfilePath(profile: string, home: string): string {
  const normalizedHome = home.replace(/\/+$/, "");
  if (normalizedHome && profile.startsWith(`${normalizedHome}/`)) {
    return `~/${profile.slice(normalizedHome.length + 1)}`;
  }
  return profile;
}

export function detectShellProfile(opts: ToolConfigOptions = {}): string {
  const home = resolveHomeDir(opts);
  const env = resolveEnv(opts);
  const platform = opts.platform ?? process.platform;
  if (env.FISH_VERSION) return join(home, ".config", "fish", "config.fish");
  if (env.ZSH_VERSION) return join(home, ".zshrc");
  const shell = (env.SHELL ?? "").trim().toLowerCase();
  if (shell.endsWith("/fish") || shell === "fish") return join(home, ".config", "fish", "config.fish");
  if (shell.endsWith("/zsh") || shell === "zsh") return join(home, ".zshrc");
  if (shell.endsWith("/bash") || shell === "bash" || env.BASH_VERSION) {
    if (platform === "darwin" && existsSync(join(home, ".bash_profile")) && !existsSync(join(home, ".bashrc"))) {
      return join(home, ".bash_profile");
    }
    return join(home, ".bashrc");
  }
  if (existsSync(join(home, ".zshrc"))) return join(home, ".zshrc");
  return join(home, ".bashrc");
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function upsertManagedBlock(existing: string, startMarker: string, endMarker: string, bodyLines: string[]): string {
  const block = [startMarker, ...bodyLines, endMarker].join("\n");
  const re = new RegExp(`^${escapeRegExp(startMarker)}\\r?\\n[\\s\\S]*?^${escapeRegExp(endMarker)}\\r?\\n?`, "m");
  if (re.test(existing)) {
    const replaced = existing.replace(re, `${block}\n`);
    return replaced.endsWith("\n") ? replaced : `${replaced}\n`;
  }
  if (!existing.trim()) return `${block}\n`;
  const trimmedEnd = existing.replace(/\s+$/, "");
  return `${trimmedEnd}\n\n${block}\n`;
}

export function removeManagedBlock(existing: string, startMarker: string, endMarker: string): { content: string; changed: boolean } {
  const re = new RegExp(`(?:\\r?\\n)*^${escapeRegExp(startMarker)}\\r?\\n[\\s\\S]*?^${escapeRegExp(endMarker)}\\r?\\n?`, "m");
  if (!re.test(existing)) return { content: existing, changed: false };
  const replaced = existing.replace(re, "\n").replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
  return { content: replaced ? `${replaced}\n` : "", changed: true };
}

/* ----------------------------- Codex TOML ----------------------------- */

function tomlQuote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r")}"`;
}

function findFirstTableLineIndex(lines: string[]): number {
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i]!)) return i;
  }
  return lines.length;
}

const TOP_LEVEL_MODEL_PROVIDER_RE = /^(\s*)model_provider\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^\s#]+))(\s*(?:#.*)?)$/;

function unescapeTomlBasic(raw: string): string {
  return raw.replace(/\\(["\\ntr])/g, (_, ch: string) => {
    if (ch === "n") return "\n";
    if (ch === "t") return "\t";
    if (ch === "r") return "\r";
    return ch;
  });
}

function extractTopLevelModelProvider(content: string): string | null {
  const lines = content.split(/\r?\n/);
  const limit = findFirstTableLineIndex(lines);
  for (let i = 0; i < limit; i++) {
    const m = lines[i]!.match(TOP_LEVEL_MODEL_PROVIDER_RE);
    if (m) {
      if (m[2] !== undefined) return unescapeTomlBasic(m[2]);
      if (m[3] !== undefined) return m[3];
      if (m[4] !== undefined) return m[4];
    }
  }
  return null;
}

export function updateCodexConfigToml(
  existing: string,
  params: { baseUrl: string; apiKey: string; providerName?: string },
): { content: string; previousModelProvider: string | null } {
  const stripped = removeManagedBlock(existing, HELM_BLOCK_START, HELM_BLOCK_END).content;
  const normalized = stripped.replace(/\r\n/g, "\n");
  const lines = normalized === "" ? [] : normalized.replace(/\n$/, "").split("\n");
  const firstTable = findFirstTableLineIndex(lines);

  let previousModelProvider: string | null = null;
  let replaced = false;
  for (let i = 0; i < firstTable; i++) {
    const m = lines[i]!.match(TOP_LEVEL_MODEL_PROVIDER_RE);
    if (m) {
      previousModelProvider = m[2] !== undefined ? unescapeTomlBasic(m[2]) : (m[3] ?? m[4] ?? null);
      const indent = m[1] ?? "";
      const trailing = m[5] ?? "";
      lines[i] = `${indent}model_provider = "helm"${trailing}`;
      replaced = true;
      break;
    }
  }

  if (!replaced) {
    if (firstTable === 0) {
      if (lines.length === 0) {
        lines.push('model_provider = "helm"');
      } else {
        lines.unshift('model_provider = "helm"', "");
      }
    } else {
      // Insert after the last non-blank line in the top-level section so it stays before any [table].
      let insertAt = firstTable;
      while (insertAt > 0 && lines[insertAt - 1]!.trim() === "") insertAt--;
      lines.splice(insertAt, 0, 'model_provider = "helm"');
    }
  }

  const baseBody = lines.length ? `${lines.join("\n")}\n` : "";
  const blockLines = [
    "[model_providers.helm]",
    `name = ${tomlQuote(params.providerName ?? "Helm Hub")}`,
    `base_url = ${tomlQuote(params.baseUrl)}`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
    `experimental_bearer_token = ${tomlQuote(params.apiKey)}`,
  ];
  const content = upsertManagedBlock(baseBody, HELM_BLOCK_START, HELM_BLOCK_END, blockLines);
  return { content, previousModelProvider };
}

export function removeCodexConfigToml(
  existing: string,
  previousModelProvider: string | null,
): { content: string; changed: boolean } {
  const removedBlock = removeManagedBlock(existing, HELM_BLOCK_START, HELM_BLOCK_END);
  let changed = removedBlock.changed;
  const normalized = removedBlock.content.replace(/\r\n/g, "\n");
  const lines = normalized === "" ? [] : normalized.replace(/\n$/, "").split("\n");
  const firstTable = findFirstTableLineIndex(lines);

  for (let i = 0; i < firstTable; i++) {
    const m = lines[i]!.match(TOP_LEVEL_MODEL_PROVIDER_RE);
    if (!m) continue;
    const current = m[2] !== undefined ? unescapeTomlBasic(m[2]) : (m[3] ?? m[4] ?? null);
    if (current === "helm") {
      if (previousModelProvider !== null) {
        lines[i] = `${m[1] ?? ""}model_provider = ${tomlQuote(previousModelProvider)}${m[5] ?? ""}`;
      } else {
        lines.splice(i, 1);
        // Clean up leading blank lines if model_provider was inserted right above the first table.
        while (i < lines.length && lines[i]!.trim() === "" && (i === 0 || lines[i - 1]!.trim() === "")) {
          lines.splice(i, 1);
        }
      }
      changed = true;
      break;
    }
  }

  const joined = lines.join("\n").replace(/^\n+/, "").replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
  return { content: joined ? `${joined}\n` : "", changed };
}

/* ----------------------------- Claude Code ----------------------------- */

export function setupClaude(input: ToolSetupInput): ToolSetupResult {
  const home = resolveHomeDir(input);
  const hubUrl = normalizeHubUrl(input.hubUrl);
  const providerUrl = `${hubUrl}/p/${input.slug}`;
  const settingsFile = join(home, ".claude", "settings.json");
  const claudeJsonFile = join(home, ".claude.json");
  const dryRun = !!input.dryRun;

  const state = loadCliToolsState(input);
  const existingSettings = readJsonObject(settingsFile);
  const existingEnvRaw = existingSettings.data.env;
  const hadEnvObject = existingEnvRaw !== undefined && typeof existingEnvRaw === "object" && !Array.isArray(existingEnvRaw);
  const existingEnv: Record<string, unknown> = hadEnvObject ? { ...(existingEnvRaw as Record<string, unknown>) } : {};

  // What was there before the Hub, also when the person has changed it since.
  const kept = extractSlugFromHubPath(String(existingEnv.ANTHROPIC_BASE_URL)) ? state.tools.claude : undefined;
  const previousEnv: Record<string, string | null> = kept?.previousEnv ?? {};
  if (!kept) {
    for (const key of CLAUDE_MANAGED_ENV_KEYS) {
      const val = existingEnv[key];
      previousEnv[key] = typeof val === "string" ? val : null;
    }
  }

  const nextSettings: Record<string, unknown> = {
    ...existingSettings.data,
    env: {
      ...existingEnv,
      ANTHROPIC_BASE_URL: providerUrl,
      ANTHROPIC_AUTH_TOKEN: input.apiKey,
      ANTHROPIC_API_KEY: "",
    },
  };

  const existingClaudeJson = readJsonObject(claudeJsonFile);
  const previousOnboarding: boolean | null =
    state.tools.claude?.previousOnboarding !== undefined
      ? state.tools.claude.previousOnboarding
      : typeof existingClaudeJson.data.hasCompletedOnboarding === "boolean"
        ? existingClaudeJson.data.hasCompletedOnboarding
        : null;
  const needsOnboardingUpdate = existingClaudeJson.data.hasCompletedOnboarding !== true;
  const nextClaudeJson: Record<string, unknown> = {
    ...existingClaudeJson.data,
    hasCompletedOnboarding: true,
  };

  const actions: PlannedAction[] = [
    {
      file: settingsFile,
      action: existingSettings.exists ? "update" : "create",
      summary: `Set env.ANTHROPIC_BASE_URL=${providerUrl}, env.ANTHROPIC_AUTH_TOKEN=${maskSecret(input.apiKey)}, env.ANTHROPIC_API_KEY=""`,
      preview: JSON.stringify(
        {
          env: {
            ANTHROPIC_BASE_URL: providerUrl,
            ANTHROPIC_AUTH_TOKEN: maskSecret(input.apiKey),
            ANTHROPIC_API_KEY: "",
          },
        },
        null,
        2,
      ),
    },
    {
      file: claudeJsonFile,
      action: !existingClaudeJson.exists ? "create" : needsOnboardingUpdate ? "update" : "none",
      summary: needsOnboardingUpdate ? "Set hasCompletedOnboarding=true" : "hasCompletedOnboarding already true",
    },
  ];

  const warnings: string[] = [];
  const credsPath = join(home, ".claude", ".credentials.json");
  if (existsSync(credsPath)) {
    warnings.push(
      `Existing Claude OAuth credentials found at ${credsPath}. Run 'claude /logout' if Claude Code warns about an auth conflict.`,
    );
  } else {
    warnings.push("Run 'claude /logout' if Claude Code warns about an auth conflict.");
  }

  if (!dryRun) {
    writeAtomic(settingsFile, `${JSON.stringify(nextSettings, null, 2)}\n`, 0o600);
    if (!existingClaudeJson.exists || needsOnboardingUpdate) {
      writeAtomic(claudeJsonFile, `${JSON.stringify(nextClaudeJson, null, 2)}\n`);
    }
    state.tools.claude = {
      providerSlug: input.slug,
      providerUrl,
      updatedAt: new Date().toISOString(),
      previousEnv,
      hadEnvObject: state.tools.claude?.hadEnvObject ?? hadEnvObject,
      createdSettingsFile: state.tools.claude?.createdSettingsFile ?? !existingSettings.exists,
      previousOnboarding,
      createdClaudeJson: state.tools.claude?.createdClaudeJson ?? !existingClaudeJson.exists,
    };
    saveCliToolsState(state, input);
  }

  return { tool: "claude", providerSlug: input.slug, providerUrl, dryRun, actions, warnings };
}

export function unsetupClaude(input: ToolUnsetupInput = {}): ToolUnsetupResult {
  const home = resolveHomeDir(input);
  const settingsFile = join(home, ".claude", "settings.json");
  const claudeJsonFile = join(home, ".claude.json");
  const dryRun = !!input.dryRun;
  const state = loadCliToolsState(input);
  const saved = state.tools.claude;
  const actions: PlannedAction[] = [];
  const warnings: string[] = [];
  let changed = false;

  if (existsSync(settingsFile)) {
    const existing = readJsonObject(settingsFile);
    const envRaw = existing.data.env;
    if (envRaw && typeof envRaw === "object" && !Array.isArray(envRaw)) {
      const envObj = { ...(envRaw as Record<string, unknown>) };
      const baseUrl = typeof envObj.ANTHROPIC_BASE_URL === "string" ? envObj.ANTHROPIC_BASE_URL : undefined;
      const looksManaged = !!saved || !!extractSlugFromHubPath(baseUrl);
      if (looksManaged) {
        let envChanged = false;
        for (const key of CLAUDE_MANAGED_ENV_KEYS) {
          const prev = saved?.previousEnv?.[key] ?? null;
          if (prev === null) {
            if (key in envObj) {
              delete envObj[key];
              envChanged = true;
            }
          } else if (envObj[key] !== prev) {
            envObj[key] = prev;
            envChanged = true;
          }
        }
        if (envChanged) {
          const next: Record<string, unknown> = { ...existing.data };
          if (saved && !saved.hadEnvObject && Object.keys(envObj).length === 0) {
            delete next.env;
          } else {
            next.env = envObj;
          }
          actions.push({
            file: settingsFile,
            action: "restore",
            summary: "Restore Anthropic env keys in Claude settings",
          });
          if (!dryRun) writeAtomic(settingsFile, `${JSON.stringify(next, null, 2)}\n`);
          changed = true;
        }
      }
    }
  }

  if (saved && !input.keepOnboarding && saved.previousOnboarding !== undefined && saved.previousOnboarding !== true && existsSync(claudeJsonFile)) {
    const existing = readJsonObject(claudeJsonFile);
    const next = { ...existing.data };
    if (saved.previousOnboarding === null) {
      if ("hasCompletedOnboarding" in next) {
        delete next.hasCompletedOnboarding;
        actions.push({ file: claudeJsonFile, action: "restore", summary: "Remove hasCompletedOnboarding added by Helm" });
        if (!dryRun) writeAtomic(claudeJsonFile, `${JSON.stringify(next, null, 2)}\n`);
        changed = true;
      }
    } else if (next.hasCompletedOnboarding !== saved.previousOnboarding) {
      next.hasCompletedOnboarding = saved.previousOnboarding;
      actions.push({ file: claudeJsonFile, action: "restore", summary: "Restore hasCompletedOnboarding in ~/.claude.json" });
      if (!dryRun) writeAtomic(claudeJsonFile, `${JSON.stringify(next, null, 2)}\n`);
      changed = true;
    }
  }

  if (saved) {
    changed = true;
    if (!dryRun) {
      delete state.tools.claude;
      saveCliToolsState(state, input);
    }
  }

  return { tool: "claude", dryRun, changed, actions, warnings };
}

/* ----------------------------- Codex CLI ----------------------------- */

export function setupCodex(input: ToolSetupInput): ToolSetupResult {
  const home = resolveHomeDir(input);
  const hubUrl = normalizeHubUrl(input.hubUrl);
  const providerUrl = `${hubUrl}/p/${input.slug}/v1`;
  const configFile = join(home, ".codex", "config.toml");
  const dryRun = !!input.dryRun;

  const state = loadCliToolsState(input);
  const existed = existsSync(configFile);
  const existing = existed ? readFileSync(configFile, "utf8") : "";
  const updated = updateCodexConfigToml(existing, { baseUrl: providerUrl, apiKey: input.apiKey });

  // What was there before the Hub, also when the person has changed it since.
  const previousModelProvider = updated.previousModelProvider === "helm" ? state.tools.codex?.previousModelProvider ?? null : updated.previousModelProvider;

  const previewLines = [
    'model_provider = "helm"',
    "",
    "[model_providers.helm]",
    'name = "Helm Hub"',
    `base_url = ${tomlQuote(providerUrl)}`,
    'wire_api = "responses"',
    "requires_openai_auth = false",
    `experimental_bearer_token = ${tomlQuote(maskSecret(input.apiKey))}`,
  ].join("\n");

  const actions: PlannedAction[] = [
    {
      file: configFile,
      action: existed ? "update" : "create",
      summary: `Set model_provider = "helm" and [model_providers.helm] base_url = "${providerUrl}"`,
      preview: previewLines,
    },
  ];

  if (!dryRun) {
    writeAtomic(configFile, updated.content, 0o600);
    state.tools.codex = {
      providerSlug: input.slug,
      providerUrl,
      updatedAt: new Date().toISOString(),
      previousModelProvider,
      createdConfigFile: state.tools.codex?.createdConfigFile ?? !existed,
    };
    saveCliToolsState(state, input);
  }

  return { tool: "codex", providerSlug: input.slug, providerUrl, dryRun, actions, warnings: [] };
}

export function unsetupCodex(input: ToolUnsetupInput = {}): ToolUnsetupResult {
  const home = resolveHomeDir(input);
  const configFile = join(home, ".codex", "config.toml");
  const dryRun = !!input.dryRun;
  const state = loadCliToolsState(input);
  const saved = state.tools.codex;
  const actions: PlannedAction[] = [];
  let changed = false;

  if (existsSync(configFile)) {
    const existing = readFileSync(configFile, "utf8");
    const removed = removeCodexConfigToml(existing, saved?.previousModelProvider ?? null);
    if (removed.changed) {
      actions.push({
        file: configFile,
        action: saved?.previousModelProvider ? "restore" : "remove-section",
        summary: saved?.previousModelProvider
          ? `Remove [model_providers.helm] block and restore model_provider = "${saved.previousModelProvider}"`
          : "Remove [model_providers.helm] block and model_provider = \"helm\"",
      });
      if (!dryRun) writeAtomic(configFile, removed.content);
      changed = true;
    }
  }

  if (saved) {
    changed = true;
    if (!dryRun) {
      delete state.tools.codex;
      saveCliToolsState(state, input);
    }
  }

  return { tool: "codex", dryRun, changed, actions, warnings: [] };
}

/* ----------------------------- Antigravity CLI ----------------------------- */

function stripLegacyHelmCustomModels(
  settings: Record<string, unknown>,
  savedCustomModelName?: string,
): { settings: Record<string, unknown>; cleaned: boolean } {
  const next: Record<string, unknown> = { ...settings };
  const rawCfg = next.customModelsConfig;
  if (!rawCfg || typeof rawCfg !== "object" || Array.isArray(rawCfg)) {
    return { settings: next, cleaned: false };
  }
  const customCfg = { ...(rawCfg as Record<string, unknown>) };
  if (!Array.isArray(customCfg.customModels)) {
    return { settings: next, cleaned: false };
  }
  const before = customCfg.customModels.length;
  const filtered = customCfg.customModels.filter((item) => {
    if (!item || typeof item !== "object") return true;
    const obj = item as Record<string, unknown>;
    if (savedCustomModelName && obj.modelName === savedCustomModelName) return false;
    if (typeof obj.modelName === "string" && /^gemini-api:\/\/https?:\/\/.+\/p\/[^/]+\/models\//i.test(obj.modelName)) {
      return false;
    }
    if (typeof obj.label === "string" && obj.label.startsWith("Helm Hub")) return false;
    return true;
  });
  if (filtered.length === before) {
    return { settings: next, cleaned: false };
  }
  if (filtered.length === 0 && Object.keys(customCfg).length === 1) {
    delete next.customModelsConfig;
  } else {
    customCfg.customModels = filtered;
    next.customModelsConfig = customCfg;
  }
  return { settings: next, cleaned: true };
}

export function setupAntigravity(input: ToolSetupInput): ToolSetupResult {
  const home = resolveHomeDir(input);
  const hubUrl = normalizeHubUrl(input.hubUrl);
  const providerUrl = `${hubUrl}/p/${input.slug}`;
  const settingsFile = join(home, ".gemini", "antigravity-cli", "settings.json");
  const dryRun = !!input.dryRun;

  const state = loadCliToolsState(input);
  const existingSettings = readJsonObject(settingsFile);
  const previousModelProvider: string | null =
    state.tools.antigravity !== undefined
      ? state.tools.antigravity.previousModelProvider
      : typeof existingSettings.data.modelProvider === "string"
        ? existingSettings.data.modelProvider
        : null;

  // `agy` routes direct Gemini API traffic via `modelProvider: "gemini"` + GEMINI_API_KEY + GOOGLE_GEMINI_BASE_URL
  // (using its own native model catalog — never write invalid `customModelsConfig`). Clean up any legacy Helm entry.
  const repaired = stripLegacyHelmCustomModels(existingSettings.data, state.tools.antigravity?.customModelName);
  const nextSettings: Record<string, unknown> = {
    ...repaired.settings,
    modelProvider: "gemini",
  };

  const env = resolveEnv(input);
  const writeShell = input.writeShell ?? true;
  const detectedProfile = input.shellProfile ?? detectShellProfile(input);
  const shellExports = [
    formatShellExport(detectedProfile, "GEMINI_API_KEY", input.apiKey),
    formatShellExport(detectedProfile, "GOOGLE_GEMINI_BASE_URL", providerUrl),
  ];

  const actions: PlannedAction[] = [
    {
      file: settingsFile,
      action: existingSettings.exists ? "update" : "create",
      summary: repaired.cleaned
        ? 'Set modelProvider="gemini" and remove legacy Helm customModelsConfig'
        : 'Set modelProvider="gemini" (uses agy native model catalog via GOOGLE_GEMINI_BASE_URL)',
      preview: JSON.stringify({ modelProvider: "gemini" }, null, 2),
    },
  ];

  const warnings: string[] = [];
  let shellProfile: string | undefined;
  let shellNeedsReload = false;
  if (writeShell) {
    shellProfile = detectedProfile;
    const existingProfile = existsSync(shellProfile) ? readFileSync(shellProfile, "utf8") : "";
    const nextProfile = upsertManagedBlock(existingProfile, HELM_BLOCK_START, HELM_BLOCK_END, shellExports);
    actions.push({
      file: shellProfile,
      action: existsSync(shellProfile) ? "update" : "create",
      summary: "Update # >>> helm-hub >>> block with GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL",
      preview: [
        HELM_BLOCK_START,
        formatShellExport(shellProfile, "GEMINI_API_KEY", maskSecret(input.apiKey)),
        formatShellExport(shellProfile, "GOOGLE_GEMINI_BASE_URL", providerUrl),
        HELM_BLOCK_END,
      ].join("\n"),
    });
    if (!dryRun) writeAtomic(shellProfile, nextProfile);
    shellNeedsReload = env.GEMINI_API_KEY !== input.apiKey || env.GOOGLE_GEMINI_BASE_URL !== providerUrl;
  } else {
    warnings.push(
      "agy requires GEMINI_API_KEY and GOOGLE_GEMINI_BASE_URL in your shell. Export the lines above or re-run 'helm hub setup antigravity' without --no-shell to persist them.",
    );
  }

  if (!dryRun) {
    writeAtomic(settingsFile, `${JSON.stringify(nextSettings, null, 2)}\n`);
    state.tools.antigravity = {
      providerSlug: input.slug,
      providerUrl,
      updatedAt: new Date().toISOString(),
      previousModelProvider,
      createdSettingsFile: state.tools.antigravity?.createdSettingsFile ?? !existingSettings.exists,
      ...(shellProfile ? { shellProfile } : state.tools.antigravity?.shellProfile ? { shellProfile: state.tools.antigravity.shellProfile } : {}),
    };
    saveCliToolsState(state, input);
  }

  return {
    tool: "antigravity",
    providerSlug: input.slug,
    providerUrl,
    dryRun,
    actions,
    warnings,
    shellExports,
    ...(shellProfile ? { shellProfile, shellNeedsReload } : {}),
  };
}

export function unsetupAntigravity(input: ToolUnsetupInput = {}): ToolUnsetupResult {
  const home = resolveHomeDir(input);
  const settingsFile = join(home, ".gemini", "antigravity-cli", "settings.json");
  const dryRun = !!input.dryRun;
  const state = loadCliToolsState(input);
  const saved = state.tools.antigravity;
  const actions: PlannedAction[] = [];
  let changed = false;

  if (existsSync(settingsFile)) {
    const existing = readJsonObject(settingsFile);
    const repaired = stripLegacyHelmCustomModels(existing.data, saved?.customModelName);
    const next = repaired.settings;
    let settingsChanged = repaired.cleaned;

    if (saved) {
      if (saved.previousModelProvider === null) {
        if ("modelProvider" in next) {
          delete next.modelProvider;
          settingsChanged = true;
        }
      } else if (next.modelProvider !== saved.previousModelProvider) {
        next.modelProvider = saved.previousModelProvider;
        settingsChanged = true;
      }
    }

    if (settingsChanged) {
      actions.push({
        file: settingsFile,
        action: "restore",
        summary: "Restore modelProvider in Antigravity settings",
      });
      if (!dryRun) writeAtomic(settingsFile, `${JSON.stringify(next, null, 2)}\n`);
      changed = true;
    }
  }

  const candidateProfiles = [
    ...new Set(
      [
        saved?.shellProfile,
        join(home, ".zshrc"),
        join(home, ".bashrc"),
        join(home, ".bash_profile"),
        join(home, ".config", "fish", "config.fish"),
      ].filter(Boolean) as string[],
    ),
  ];
  for (const profile of candidateProfiles) {
    if (!existsSync(profile)) continue;
    const content = readFileSync(profile, "utf8");
    const removed = removeManagedBlock(content, HELM_BLOCK_START, HELM_BLOCK_END);
    if (removed.changed) {
      actions.push({
        file: profile,
        action: "remove-section",
        summary: "Remove # >>> helm-hub >>> block from shell profile",
      });
      if (!dryRun) writeAtomic(profile, removed.content);
      changed = true;
    }
  }

  if (saved) {
    changed = true;
    if (!dryRun) {
      delete state.tools.antigravity;
      saveCliToolsState(state, input);
    }
  }

  return { tool: "antigravity", dryRun, changed, actions, warnings: [] };
}

/* ----------------------------- OpenAI-compatible ----------------------------- */

export function setupOpenAi(input: ToolSetupInput): ToolSetupResult {
  const env = resolveEnv(input);
  const hubUrl = normalizeHubUrl(input.hubUrl);
  const providerUrl = `${hubUrl}/p/${input.slug}/v1`;
  const dryRun = !!input.dryRun;
  const writeShell = input.writeShell ?? true;
  const state = loadCliToolsState(input);
  const detectedProfile = detectShellProfile(input);
  const shellExports = [
    formatShellExport(detectedProfile, "OPENAI_BASE_URL", providerUrl),
    formatShellExport(detectedProfile, "OPENAI_API_KEY", input.apiKey),
  ];
  const actions: PlannedAction[] = [];

  let shellProfile: string | undefined;
  let shellNeedsReload = false;
  if (writeShell) {
    shellProfile = detectedProfile;
    const existingProfile = existsSync(shellProfile) ? readFileSync(shellProfile, "utf8") : "";
    const nextProfile = upsertManagedBlock(existingProfile, HELM_OPENAI_BLOCK_START, HELM_OPENAI_BLOCK_END, shellExports);
    actions.push({
      file: shellProfile,
      action: existsSync(shellProfile) ? "update" : "create",
      summary: "Update # >>> helm-hub-openai >>> block with OPENAI_BASE_URL and OPENAI_API_KEY",
      preview: [
        HELM_OPENAI_BLOCK_START,
        formatShellExport(shellProfile, "OPENAI_BASE_URL", providerUrl),
        formatShellExport(shellProfile, "OPENAI_API_KEY", maskSecret(input.apiKey)),
        HELM_OPENAI_BLOCK_END,
      ].join("\n"),
    });
    if (!dryRun) {
      writeAtomic(shellProfile, nextProfile);
      state.tools.openai = {
        providerSlug: input.slug,
        providerUrl,
        updatedAt: new Date().toISOString(),
        shellProfile,
      };
      saveCliToolsState(state, input);
    }
    shellNeedsReload = env.OPENAI_API_KEY !== input.apiKey || env.OPENAI_BASE_URL !== providerUrl;
  }

  return {
    tool: "openai",
    providerSlug: input.slug,
    providerUrl,
    dryRun,
    actions,
    warnings: [],
    shellExports,
    ...(shellProfile ? { shellProfile, shellNeedsReload } : {}),
  };
}

export function unsetupOpenAi(input: ToolUnsetupInput = {}): ToolUnsetupResult {
  const home = resolveHomeDir(input);
  const dryRun = !!input.dryRun;
  const state = loadCliToolsState(input);
  const saved = state.tools.openai;
  const actions: PlannedAction[] = [];
  let changed = false;

  const candidateProfiles = [
    ...new Set(
      [
        saved?.shellProfile,
        join(home, ".zshrc"),
        join(home, ".bashrc"),
        join(home, ".bash_profile"),
        join(home, ".config", "fish", "config.fish"),
      ].filter(Boolean) as string[],
    ),
  ];
  for (const profile of candidateProfiles) {
    if (!existsSync(profile)) continue;
    const content = readFileSync(profile, "utf8");
    const removed = removeManagedBlock(content, HELM_OPENAI_BLOCK_START, HELM_OPENAI_BLOCK_END);
    if (removed.changed) {
      actions.push({
        file: profile,
        action: "remove-section",
        summary: "Remove # >>> helm-hub-openai >>> block from shell profile",
      });
      if (!dryRun) writeAtomic(profile, removed.content);
      changed = true;
    }
  }

  if (saved) {
    changed = true;
    if (!dryRun) {
      delete state.tools.openai;
      saveCliToolsState(state, input);
    }
  }

  return { tool: "openai", dryRun, changed, actions, warnings: [] };
}

/* ----------------------------- Dispatch Helpers ----------------------------- */

export function setupTool(tool: CodingTool, input: ToolSetupInput): ToolSetupResult {
  switch (tool) {
    case "claude":
      return setupClaude(input);
    case "codex":
      return setupCodex(input);
    case "antigravity":
      return setupAntigravity(input);
    case "openai":
      return setupOpenAi(input);
  }
}

export function unsetupTool(tool: CodingTool, input: ToolUnsetupInput = {}): ToolUnsetupResult {
  switch (tool) {
    case "claude":
      return unsetupClaude(input);
    case "codex":
      return unsetupCodex(input);
    case "antigravity":
      return unsetupAntigravity(input);
    case "openai":
      return unsetupOpenAi(input);
  }
}

/** A key that stands where `helm hub setup` put one, still next to the address it put there. */
export interface ToolKey { tool: CodingTool; file: string; providerUrl: string; key: string }

const KEY_NAME = { codex: "experimental_bearer_token", antigravity: "GEMINI_API_KEY", openai: "OPENAI_API_KEY" } as const;
const quoteOf = (tool: CodingTool) => tool === "codex" ? tomlQuote : shellDoubleQuote;
const blockOf = (tool: CodingTool): RegExp => {
  const [start, end] = tool === "openai" ? [HELM_OPENAI_BLOCK_START, HELM_OPENAI_BLOCK_END] : [HELM_BLOCK_START, HELM_BLOCK_END];
  return new RegExp(`^${escapeRegExp(start)}\\r?\\n[\\s\\S]*?^${escapeRegExp(end)}`, "m");
};

function keyIn(tool: CodingTool, text: string, providerUrl: string): string | undefined {
  if (tool === "claude") {
    const { env } = JSON.parse(text) as { env?: Record<string, unknown> };
    return env?.ANTHROPIC_BASE_URL === providerUrl && typeof env.ANTHROPIC_AUTH_TOKEN === "string" ? env.ANTHROPIC_AUTH_TOKEN : undefined;
  }
  const block = blockOf(tool).exec(text)?.[0];
  if (!block?.includes(quoteOf(tool)(providerUrl))) return undefined;
  // TOML, sh and fish: `name = "…"`, `export NAME="…"`, `set -gx NAME "…"`.
  return new RegExp(`${KEY_NAME[tool]}[\\s=]+"((?:[^"\\\\]|\\\\.)*)"`).exec(block)?.[1]?.replace(/\\(.)/g, "$1");
}

/** The keys in the files that `helm hub setup` wrote. Not in it: a tool that was not set up by it, or points somewhere else by now. */
export function readToolKeys(opts: ToolConfigOptions, failed?: (file: string, error: Error) => void): ToolKey[] {
  const home = resolveHomeDir(opts);
  const { claude, codex, antigravity, openai } = loadCliToolsState(opts).tools;
  return ([
    ["claude", claude?.providerUrl, join(home, ".claude", "settings.json")],
    ["codex", codex?.providerUrl, join(home, ".codex", "config.toml")],
    ["antigravity", antigravity?.providerUrl, antigravity?.shellProfile],
    ["openai", openai?.providerUrl, openai?.shellProfile],
  ] as const).flatMap(([tool, providerUrl, file]) => {
    if (!file || !providerUrl || !existsSync(file)) return [];
    try {
      const key = keyIn(tool, readFileSync(file, "utf8"), providerUrl);
      return key ? [{ tool, file, providerUrl, key }] : [];
    } catch (error) {
      failed?.(file, error as Error);
      return [];
    }
  });
}

/** Puts `newKey` in the place of each of these keys. Nothing else in the files changes. Returns the changed files. */
export function replaceToolKeys(keys: readonly ToolKey[], newKey: string, failed: (file: string, error: Error) => void): string[] {
  const changed = new Set<string>();
  for (const { tool, file, key } of keys) {
    try {
      const text = readFileSync(file, "utf8");
      const quote = quoteOf(tool);
      writeAtomic(file, tool === "claude"
        ? text.replace(new RegExp(`("ANTHROPIC_AUTH_TOKEN"\\s*:\\s*)${escapeRegExp(JSON.stringify(key))}`), (_, name: string) => name + JSON.stringify(newKey))
        : text.replace(blockOf(tool), (block) => block.replaceAll(quote(key), () => quote(newKey))));
      changed.add(file);
    } catch (error) {
      failed(file, error as Error);
    }
  }
  return [...changed];
}

/** An address that can lead to the Hub, and the keys that go there. */
const EXPORTED = [
  ["GOOGLE_GEMINI_BASE_URL", "GEMINI_API_KEY"], ["OPENAI_BASE_URL", "OPENAI_API_KEY"], ["ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN"],
] as const;

/**
 * Every Hub key that `helm hub setup` left on this computer: in the tools' files, and in an environment that came from the
 * shell profile, beside the address of a Hub. It may be an older one than Helm has, and look like the key of any vendor.
 */
export function setupHubKeys(env: Record<string, string | undefined>): string[] {
  const exported = EXPORTED.flatMap(([address, ...keys]) => extractSlugFromHubPath(env[address]) ? keys.flatMap((name) => env[name]?.trim() || []) : []);
  return [...exported, ...(env.HOME ?? env.USERPROFILE ? readToolKeys({ env }).map(({ key }) => key) : [])];
}

/** The environment without what `helm hub setup` put in the shell profile. */
export function withoutHubExports(env: Record<string, string | undefined>): Record<string, string | undefined> {
  const out = { ...env };
  for (const [address, ...keys] of EXPORTED) if (extractSlugFromHubPath(env[address])) for (const name of [address, ...keys]) delete out[name];
  return out;
}

/** What `helm hub setup`, or helmd in a Cloud Pod, put in a tool's settings, as long as the tool goes by it. */
function hubSetup(tool: CodingTool, opts: ToolConfigOptions): ToolKey | undefined {
  const found = readToolKeys(opts).find((entry) => entry.tool === tool);
  return tool !== "codex" || (found && inspectCodexConfig(resolveHomeDir(opts), loadCliToolsState(opts)).configured) ? found : undefined;
}

/**
 * What was there before the Hub, of each CLI whose settings name the Hub now: Claude Code's variables, empty where it had
 * none, and Codex's model provider.
 */
export function beforeHubSetup(opts: ToolConfigOptions): { claude?: Record<string, string>; codex?: string } {
  const home = resolveHomeDir(opts);
  const state = loadCliToolsState(opts);
  const { claude, codex } = state.tools;
  return {
    ...(inspectClaudeConfig(home, state).configured && { claude: Object.fromEntries(CLAUDE_MANAGED_ENV_KEYS.map((name) => [name, claude?.previousEnv[name] ?? ""])) }),
    ...(inspectCodexConfig(home, state).configured && { codex: codex?.previousModelProvider ?? "openai" }),
  };
}

const HARNESS = { claude: "claude-acp", codex: "codex-acp" } as const;

/**
 * Replace ONLY the provider URL in a Helm-managed config file, keeping formatting, comments, key order,
 * permissions, symlinks, and the pre-Helm restore record in `cli-tools-state.json`. Never copies the Hub key
 * into a new file. Returns true when the file was updated.
 */
export function replaceToolProviderUrl(
  entry: Pick<ToolKey, "tool" | "file" | "providerUrl">,
  newSlug: string,
  newUrl: string,
  opts: ToolConfigOptions = {},
): boolean {
  if (entry.providerUrl === newUrl || !existsSync(entry.file)) return false;
  const text = readFileSync(entry.file, "utf8");
  let next: string;
  if (entry.tool === "claude") {
    next = text.replace(
      new RegExp(`("ANTHROPIC_BASE_URL"\\s*:\\s*)${escapeRegExp(JSON.stringify(entry.providerUrl))}`),
      (_, prefix: string) => prefix + JSON.stringify(newUrl),
    );
  } else if (entry.tool === "codex") {
    next = text.replace(blockOf("codex"), (block) =>
      block.replace(
        new RegExp(`(^\\s*base_url\\s*=\\s*)${escapeRegExp(tomlQuote(entry.providerUrl))}`, "m"),
        (_, prefix: string) => prefix + tomlQuote(newUrl),
      ),
    );
  } else {
    const varName = entry.tool === "openai" ? "OPENAI_BASE_URL" : "GOOGLE_GEMINI_BASE_URL";
    next = text.replace(blockOf(entry.tool), (block) =>
      block.replace(
        new RegExp(`(${varName}[\\s=]+)${escapeRegExp(shellDoubleQuote(entry.providerUrl))}`),
        (_, prefix: string) => prefix + shellDoubleQuote(newUrl),
      ),
    );
  }
  if (next === text) return false;
  writeAtomic(entry.file, next);
  const state = loadCliToolsState(opts);
  const saved = state.tools[entry.tool];
  if (saved) {
    saved.providerSlug = newSlug;
    saved.providerUrl = newUrl;
    saved.updatedAt = new Date().toISOString();
    saveCliToolsState(state, opts);
  }
  return true;
}

/**
 * Keeps the CLIs that people use in a terminal on the Hub's pooled `/p/<type>` provider. In a Cloud Pod this sets up
 * Claude Code and Codex, and gives them back what they had when somebody signs in to them there. Elsewhere, where a
 * file written by Helm still holds an old `/p/<old-slug>` address of the same Hub, it corrects only that address once
 * in place (keeping format, comments and permissions). Files Helm did not write are left alone.
 */
export async function keepToolsOnHub(opts: {
  env: Record<string, string | undefined>;
  hub: Pick<HubAgents, "agentMode" | "agentProvider">;
  access: Pick<HarnessAccess, "forTerminal">;
  changed: (tool: CodingTool, providerUrl: string | null) => void;
  failed: (tool: CodingTool, error: Error) => void;
}): Promise<void> {
  const { env, hub, access } = opts;
  await Promise.all((["claude", "codex", "antigravity"] as const).map(async (tool) => {
    try {
      const slug = extractSlugFromHubPath(hubSetup(tool, { env })?.providerUrl);
      const inPod = env.HELM_CLOUD_POD === "1" && tool !== "antigravity";
      if (!inPod && (!slug || hub.agentMode() === "never")) return;
      const next = inPod ? await access.forTerminal(HARNESS[tool]) : await hub.agentProvider(tool, 10_000);
      // Read again: the person may have changed it meanwhile.
      const now = hubSetup(tool, { env });
      if (next === "own") {
        if (now && unsetupTool(tool, { env, keepOnboarding: true }).changed) opts.changed(tool, null);
        return;
      }
      const to = next?.ready ? next : next?.at;
      if (!to) return;
      const cut = to.url.lastIndexOf("/p/"), hubUrl = to.url.slice(0, cut), targetSlug = to.url.slice(cut + 3);
      const targetUrl = tool === "codex" ? `${to.url}/v1` : to.url;
      const ours = now?.key === to.apiKey && now.providerUrl.startsWith(`${hubUrl}/p/`);
      if (ours) {
        if (now.providerUrl === targetUrl) return;
        if (replaceToolProviderUrl(now, targetSlug, targetUrl, { env })) opts.changed(tool, to.url);
        return;
      }
      if (!inPod) return;
      setupTool(tool, { env, hubUrl, slug: targetSlug, apiKey: to.apiKey });
      opts.changed(tool, to.url);
    } catch (error) {
      opts.failed(tool, error as Error);
    }
  }));
}
