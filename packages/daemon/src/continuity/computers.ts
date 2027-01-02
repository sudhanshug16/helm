import type { HelmCore } from "@helm/core";
import {
  ACP_DEFAULT_MODEL,
  ACP_PRESETS,
  DEFAULT_FLAGSHIP_MODEL,
  DIRECT_PROVIDER_MODELS,
  HARNESS_LABEL,
  modelConfigLabel,
  PROVIDER_LABEL,
  PROVIDER_SUPPORTED_EFFORTS,
  type AcpPreset,
  type AgentRole,
  type DirectModelProvider,
  type ModelConfig,
  type PodHarness,
} from "@helm/protocol";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { join, posix, resolve, sep } from "node:path";
import { z } from "zod";
import type { Harness } from "../acp/access";
import { findExecutable, type Env } from "../acp/presets";
import type { LlmRouter } from "../llm/router";
import { resolveHomeDir } from "../util/home-dir";

/** Replicated setting prefix: what each pod can run, also for pods that only the Hub connects. */
const COMPUTER_PREFIX = "run_pod.";

const Computer = z.object({
  /** `harnessKey`s this pod can run. */
  harnesses: z.array(z.string()),
  /** This pod's copy of the synced Cloud folder. */
  cloudFolder: z.string().optional(),
  /** Folders of agents (`acpCwd`) that exist on this pod. */
  folders: z.array(z.string()),
  /** A container in the cloud: it does not sleep. */
  alwaysOn: z.literal(true).optional(),
});
type Computer = z.infer<typeof Computer>;

/** Names what a model config needs on a pod. */
export const harnessKey = (config: ModelConfig): string =>
  config.provider !== "acp" ? `api:${config.provider}` : config.acpCommand ? `command:${config.acpCommand}` : (config.acpPreset ?? "custom");

/** Canonical key for one `(computer, AI)` attempt recorded on `AgentRun.tried`. */
export const triedPair = (podId: string, key: string): string => `${podId}:${key}`;

const toTriedSet = (tried?: Iterable<string>): ReadonlySet<string> | undefined => {
  if (!tried) return undefined;
  const set = tried instanceof Set ? tried : new Set(tried);
  return set.size ? set : undefined;
};

/** Model family shared between harnesses and direct APIs, so stand-ins stay in the same family first. */
const FAMILY: Readonly<Record<string, "gemini" | "anthropic" | "openai">> = {
  "antigravity-acp": "gemini",
  "gemini-acp": "gemini",
  "api:gemini": "gemini",
  "claude-acp": "anthropic",
  "api:anthropic": "anthropic",
  "codex-acp": "openai",
  "api:openai": "openai",
};

const FAMILY_ORDER: Readonly<Record<string, readonly string[]>> = {
  "antigravity-acp": ["gemini-acp", "api:gemini"],
  "gemini-acp": ["antigravity-acp", "api:gemini"],
  "claude-acp": ["api:anthropic"],
  "codex-acp": ["api:openai"],
};

const ACP_STAND_IN_KEYS: ReadonlySet<string> = new Set([
  "claude-acp",
  "codex-acp",
  "gemini-acp",
  "antigravity-acp",
  "opencode",
]);

const API_STAND_IN_KEYS: ReadonlySet<string> = new Set([
  "api:anthropic",
  "api:openai",
  "api:gemini",
  "api:openrouter",
]);

const GENERAL_STAND_IN_ORDER: readonly string[] = [
  "claude-acp",
  "codex-acp",
  "opencode",
  "gemini-acp",
  "antigravity-acp",
  "api:anthropic",
  "api:openai",
  "api:gemini",
  "api:openrouter",
];

/** Extra context evaluated by {@link canStandInFor} on both the handing-over and taking computers. */
export interface StandInContext {
  /** Whether `config.acpCwd` (when set) is verified present on the candidate computer. Omitted / false = unknown. */
  folderAvailable?: boolean;
  /** True when the turn carries outside-event taint (`fromOutside`). */
  fromOutside?: boolean;
}

/** True only for Helm's auto-seeded default flagship config (not a credential/endpoint pinned by hand). */
const isSeededDefaultFlagship = (config: ModelConfig): boolean =>
  config.provider === DEFAULT_FLAGSHIP_MODEL.provider
  && config.model === DEFAULT_FLAGSHIP_MODEL.model
  && config.apiKeyEnvOrRef === DEFAULT_FLAGSHIP_MODEL.apiKeyEnvOrRef
  && !config.baseUrl;

/**
 * Whether `config` permits a stand-in AI when its exact harness/provider is unavailable.
 * Custom ACP commands/args, `openai-compatible`/local models, any custom `baseUrl`, and any
 * hand-pinned direct-API credential ref get no stand-in: they stay on their configured endpoint.
 */
export const allowsStandIn = (config: ModelConfig): boolean => {
  if (config.provider === "acp") {
    return !(Boolean(config.acpCommand) || (config.acpPreset ?? "custom") === "custom" || Boolean(config.acpArgs?.length));
  }
  if (config.provider === "openai-compatible") return false;
  if (config.baseUrl) return false;
  if (config.apiKeyEnvOrRef && !isSeededDefaultFlagship(config)) return false;
  return true;
};

/**
 * Single pure least-privilege predicate: may `candidateKey` stand in for `original`?
 * Used by BOTH the handing-over computer (routing) and the taking computer (`resolveStandIn`).
 *
 * A stand-in never has more rights than the original:
 * - Direct-API roles (`api:*`) are stood in for ONLY by another Direct-API provider (`api:*`),
 *   keeping the exact same `allowedTools`, `allowedMcpServers`, `fromOutside` mark, `maxTokens`,
 *   and `temperature`. They NEVER escalate to a local ACP CLI with shell/filesystem access.
 * - Custom ACP commands, custom presets, and custom `acpArgs` (which may encode sandbox or
 *   permission flags) get no stand-in.
 * - An ACP role with `acpCwd` may only be stood in for by another built-in ACP CLI on a computer
 *   where that folder is verified available (never by `api:*`, and never when the folder is unknown).
 * - Full-access ACP roles without `acpCwd` or custom `acpArgs` may be stood in for by other
 *   built-in ACP CLIs (same full-access mode + Helm MCP enforcement) or by `api:*` (fewer rights).
 */
export function canStandInFor(
  original: ModelConfig | Pick<AgentRole, "modelConfig" | "allowedTools" | "allowedMcpServers">,
  candidateKey: string,
  ctx: StandInContext = {},
): boolean {
  const config = "modelConfig" in original ? original.modelConfig : original;
  if (!allowsStandIn(config)) return false;
  const exact = harnessKey(config);
  if (candidateKey === exact) return false;
  const candIsApi = API_STAND_IN_KEYS.has(candidateKey);
  const candIsAcp = ACP_STAND_IN_KEYS.has(candidateKey);
  if (!candIsApi && !candIsAcp) return false;

  if (config.provider !== "acp") return candIsApi;
  if (config.acpArgs?.length) return false;
  if (config.acpCwd) return candIsAcp && ctx.folderAvailable === true;
  return true;
}

/** Stand-in harness keys for `config`, best first: same model family, then claude-acp, codex-acp, opencode, other ACP, then api:* providers (filtered by {@link canStandInFor}). */
export function standInOrder(config: ModelConfig, ctx: StandInContext = { folderAvailable: !config.acpCwd }): string[] {
  if (!allowsStandIn(config)) return [];
  const exact = harnessKey(config);
  const family = FAMILY_ORDER[exact] ?? [];
  return [...new Set([...family, ...GENERAL_STAND_IN_ORDER])].filter((key) => canStandInFor(config, key, ctx));
}

/** Plain-English label for a `harnessKey` (from the canonical label tables). */
export function harnessKeyLabel(key: string): string {
  if (key.startsWith("api:")) {
    const provider = key.slice(4) as DirectModelProvider;
    return PROVIDER_LABEL[provider] ?? provider;
  }
  if (key.startsWith("command:")) {
    const cmd = key.slice(8);
    return cmd.split(/[\\/]/).pop()?.trim() || cmd;
  }
  return HARNESS_LABEL[key as Harness] ?? key;
}

/** Model string recorded on `AgentRun.model` when a stand-in executes a turn. */
export function standInRunModel(config: ModelConfig): string {
  if (config.provider === "acp") {
    const preset = config.acpPreset ?? "acp";
    return config.model === ACP_DEFAULT_MODEL ? preset : `${preset}:${config.model}`;
  }
  return `${config.provider}:${config.model}`;
}

/** Build the ephemeral `ModelConfig` for running `original` through stand-in `key`. */
export function standInConfig(
  original: ModelConfig,
  key: string,
  knownModels?: (preset: Harness) => readonly string[] | undefined,
): ModelConfig {
  if (original.baseUrl || !canStandInFor(original, key, { folderAvailable: true })) {
    throw new Error(`refused stand-in ${key} for ${harnessKey(original)}`);
  }
  const exact = harnessKey(original);
  const sameFamily = FAMILY[exact] !== undefined && FAMILY[exact] === FAMILY[key];
  if (key.startsWith("api:")) {
    const provider = key.slice(4) as Exclude<DirectModelProvider, "openai-compatible">;
    const models = DIRECT_PROVIDER_MODELS[provider];
    const keepModel = sameFamily && original.model !== ACP_DEFAULT_MODEL && models.some((m) => m.id === original.model);
    const model = keepModel ? original.model : models[0]!.id;
    const effort = original.effort && PROVIDER_SUPPORTED_EFFORTS[provider].includes(original.effort) ? original.effort : undefined;
    return {
      provider,
      model,
      ...(effort && { effort }),
      ...(original.maxTokens && { maxTokens: original.maxTokens }),
      ...(original.temperature !== undefined && { temperature: original.temperature }),
    } as ModelConfig;
  }
  const preset = key as Harness;
  let keepModel = false;
  if (sameFamily && original.model !== ACP_DEFAULT_MODEL) {
    const probed = knownModels?.(preset);
    if (probed?.length) keepModel = probed.includes(original.model);
    else {
      const familyProvider = FAMILY[key];
      keepModel = !!familyProvider && DIRECT_PROVIDER_MODELS[familyProvider].some((m) => m.id === original.model);
    }
  }
  return {
    provider: "acp",
    acpPreset: preset,
    model: keepModel ? original.model : ACP_DEFAULT_MODEL,
    ...(original.effort && { effort: original.effort }),
    ...(original.maxTokens && { maxTokens: original.maxTokens }),
    ...(original.temperature !== undefined && { temperature: original.temperature }),
    ...(original.acpCwd && { acpCwd: original.acpCwd }),
  } as ModelConfig;
}

/** Known private/sensitive subdirectories directly inside a user's home folder that may never be a Cloud folder root. */
const PRIVATE_HOME_DIRS = new Set([
  ".ssh", ".gnupg", ".gpg", ".aws", ".kube", ".docker", ".config", ".cache", ".local",
  ".helm", ".claude", ".codex", ".gemini", ".antigravity", ".npm", ".bun", ".cargo",
  ".rustup", ".git", ".pki", ".mozilla", ".thunderbird", ".azure", ".gcloud",
  "library", "appdata", "application data", "local settings", "keychains", "cookies",
]);

/** System root directories that may never be used as a Cloud folder root (even if configured in settings). */
const SYSTEM_ROOT_PREFIXES = new Set([
  "etc", "var", "usr", "bin", "sbin", "lib", "lib64", "system", "library",
  "proc", "sys", "dev", "boot", "root", "windows", "program files", "program files (x86)", "programdata",
]);

/** Options for validating a Cloud folder root path via the positive allowlist. */
export interface CloudRootOptions {
  /** Folder(s) explicitly chosen by the owner in Helm's settings on this computer (e.g. `cloudFolderPath` or `HELM_CLOUD_WORKSPACE_DIR`). */
  allowedRoots?: readonly (string | undefined)[];
  /** True when the declaring computer is a Cloud Pod / container whose own workspace is `/workspace`. */
  containerWorkspace?: boolean;
  /** True when validating a remote peer's own declared `cloudFolder` (which may live under that peer's OS home directory). */
  remotePeer?: boolean;
  /** Override case-insensitive comparison (defaults to macOS / Windows or drive-letter paths). */
  caseInsensitive?: boolean;
}

const isCaseInsensitiveDisk = (normalized: string): boolean =>
  /^[A-Z]:\//.test(normalized) || process.platform === "darwin" || process.platform === "win32";

function canonicalPosixPath(rawPath: string): string | undefined {
  if (!rawPath || rawPath.includes("\0")) return undefined;
  const slash = rawPath.replaceAll("\\", "/");
  const isPosixAbs = slash.startsWith("/");
  const isWinAbs = /^[a-zA-Z]:\//.test(slash);
  if (!isPosixAbs && !isWinAbs) return undefined;
  if (slash.split("/").includes("..")) return undefined;
  return isPosixAbs
    ? posix.resolve(slash).replace(/\/+$/, "") || "/"
    : `${slash.slice(0, 2).toUpperCase()}${posix.resolve(slash.slice(2)).replace(/\/+$/, "")}`;
}

function tryRealPosixPath(normalized: string): string | undefined {
  if (!normalized.startsWith("/")) return undefined;
  try {
    if (!existsSync(normalized)) return undefined;
    return realpathSync(normalized).replaceAll("\\", "/").replace(/\/+$/, "") || "/";
  } catch {
    return undefined;
  }
}

function isSystemPath(normalized: string): boolean {
  const body = /^[A-Z]:\//.test(normalized) ? normalized.slice(2) : normalized;
  const parts = body.split("/").filter(Boolean);
  if (parts.length === 0) return true;
  const first = parts[0]!.toLowerCase();
  const second = parts[1]?.toLowerCase();
  if (SYSTEM_ROOT_PREFIXES.has(first)) return true;
  if (first === "private" && second && (SYSTEM_ROOT_PREFIXES.has(second) || (second === "tmp" && parts.length <= 2))) return true;
  if (first === "tmp" && parts.length <= 1) return true;
  return false;
}

function isPrivateHomeChild(firstRelSegment: string): boolean {
  const lower = firstRelSegment.toLowerCase();
  return lower.startsWith(".") || PRIVATE_HOME_DIRS.has(lower);
}

/** True when `candidate` is strictly inside `base` (depth >= 1) and returns its relative segments. */
function relSegmentsInside(candidate: string, base: string, caseInsensitive: boolean): string[] | undefined {
  const c = caseInsensitive ? candidate.toLowerCase() : candidate;
  const b = caseInsensitive ? base.toLowerCase() : base;
  if (c === b || !c.startsWith(`${b}/`)) return undefined;
  const rel = candidate.slice(base.length + 1);
  const parts = rel.split("/").filter(Boolean);
  return parts.length >= 1 ? parts : undefined;
}

/**
 * Positive allowlist for Cloud folder root paths:
 * A Cloud folder is valid ONLY when its real (normalized) path is one of:
 * 1. Inside the person's home folder at depth >= 1 and NOT inside a known private subfolder (`.ssh`, `.config`, `.helm`, `Library`, dotfiles, …);
 *    (for a remote peer's own record, also accepts standard OS home folders `/Users/<user>/<sub…>`, `/home/<user>/<sub…>`, `<Drive>:/Users/<user>/<sub…>`);
 * 2. Inside a folder explicitly chosen by the person in Helm's settings on this computer (`opts.allowedRoots`);
 * 3. The container's own `/workspace` (when `opts.containerWorkspace` is true).
 * Everything else (including `/`, `$HOME` itself, ancestors of `$HOME`, `/etc/ssh`, `/var/db`, `/tmp/shared`, `/System/Library`, `/private/etc/ssh`, and case variants on case-insensitive disks) is rejected.
 */
export function isValidCloudRoot(
  rawPath: string | undefined,
  homeDir = resolveHomeDir(),
  opts: CloudRootOptions = {},
): string | undefined {
  if (!rawPath) return undefined;
  const normalized = canonicalPosixPath(rawPath);
  if (!normalized) return undefined;
  const effective = tryRealPosixPath(normalized) ?? normalized;

  const ci = opts.caseInsensitive ?? isCaseInsensitiveDisk(effective);
  const cmp = (p: string) => (ci ? p.toLowerCase() : p);

  // Collect local home paths (lexical + realpath) so `$HOME` itself and its ancestors are NEVER allowed.
  const homeRoots: string[] = [];
  const homeNorm = canonicalPosixPath(homeDir);
  if (homeNorm) {
    homeRoots.push(homeNorm);
    const homeReal = tryRealPosixPath(homeNorm);
    if (homeReal && homeReal !== homeNorm) homeRoots.push(homeReal);
  }
  for (const h of homeRoots) {
    const hCmp = cmp(h);
    for (const c of [normalized, effective]) {
      const cCmp = cmp(c);
      if (cCmp === hCmp || hCmp.startsWith(`${cCmp}/`)) return undefined;
    }
  }

  // 1. Inside the person's home folder at depth >= 1, and not in a private home folder.
  for (const h of homeRoots) {
    // Only the real path counts: a link inside home that leads out of it is not inside home.
    const rel = relSegmentsInside(effective, h, ci);
    if (rel && !isPrivateHomeChild(rel[0]!)) return normalized;
  }
  // Only after the home folder: some systems keep home itself under a system folder (`/var/home/<user>`).
  if (isSystemPath(normalized) || isSystemPath(effective)) return undefined;

  // 1b. For a remote peer on another OS/username, accept standard OS user home folders at depth >= 1 outside private subfolders.
  if (opts.remotePeer) {
    const body = /^[A-Z]:\//.test(effective) ? effective.slice(2) : effective;
    const parts = body.split("/").filter(Boolean);
    if (parts.length >= 3) {
      const root0 = parts[0]!.toLowerCase();
      if ((root0 === "users" || root0 === "home") && !isPrivateHomeChild(parts[2]!)) return normalized;
    }
  }

  // 2. Inside a folder explicitly chosen by the owner in Helm's settings on this computer.
  for (const rawAllowed of opts.allowedRoots ?? []) {
    if (!rawAllowed) continue;
    const allowNorm = canonicalPosixPath(rawAllowed);
    if (!allowNorm) continue;
    const allowEff = tryRealPosixPath(allowNorm) ?? allowNorm;
    if (isSystemPath(allowNorm) || isSystemPath(allowEff)) continue;
    // Refuse if the chosen setting itself points at `$HOME`, an ancestor of `$HOME`, or a private home dir.
    let safeAllowed = true;
    for (const h of homeRoots) {
      const hCmp = cmp(h);
      const aCmp = cmp(allowEff);
      if (aCmp === hCmp || hCmp.startsWith(`${aCmp}/`)) { safeAllowed = false; break; }
      const rel = relSegmentsInside(allowEff, h, ci);
      if (rel && isPrivateHomeChild(rel[0]!)) { safeAllowed = false; break; }
    }
    if (!safeAllowed) continue;
    const eCmp = cmp(effective);
    const aCmp = cmp(allowEff);
    if (eCmp === aCmp || eCmp.startsWith(`${aCmp}/`)) return normalized;
  }

  // 3. Container's own `/workspace` (when declared by an always-on container).
  if (opts.containerWorkspace) {
    const eCmp = cmp(effective);
    if (eCmp === "/workspace" || eCmp.startsWith("/workspace/")) return normalized;
  }

  return undefined;
}

/**
 * Resolve a relative path strictly inside `localCloudRoot`, refusing `..` traversal and any
 * symlink (intermediate, leaf, or dangling) that escapes `localCloudRoot`.
 */
export function resolveInsideCloudRoot(
  localCloudRoot: string,
  rel: string,
  homeDir = resolveHomeDir(),
  opts: CloudRootOptions = {},
): string | undefined {
  const validRoot = isValidCloudRoot(localCloudRoot, homeDir, opts);
  if (!validRoot || !existsSync(validRoot)) return undefined;
  if (rel.includes("\0")) return undefined;
  const parts = rel ? rel.replaceAll("\\", "/").split("/") : [];
  if (parts.some((p) => !p || p === "." || p === "..")) return undefined;

  let realRoot: string;
  try {
    realRoot = realpathSync(validRoot);
  } catch {
    return undefined;
  }
  const ci = opts.caseInsensitive ?? isCaseInsensitiveDisk(validRoot);
  const inside = (candidate: string, root: string): boolean => {
    const c = ci ? candidate.toLowerCase() : candidate;
    const r = ci ? root.toLowerCase() : root;
    return c === r || c.startsWith(`${r}${sep}`);
  };
  const target = parts.length ? resolve(validRoot, ...parts) : validRoot;
  if (!inside(target, validRoot)) return undefined;

  let cur = validRoot;
  for (const part of parts) {
    cur = join(cur, part);
    try {
      const st = lstatSync(cur);
      if (st.isSymbolicLink()) {
        const realCur = realpathSync(cur);
        if (!inside(realCur, realRoot)) return undefined;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
        try {
          if (lstatSync(cur).isSymbolicLink()) return undefined;
        } catch {
          // genuinely absent path component
        }
        break;
      }
      return undefined;
    }
  }
  if (existsSync(target)) {
    try {
      const realTarget = realpathSync(target);
      if (!inside(realTarget, realRoot)) return undefined;
    } catch {
      return undefined;
    }
  }
  return target;
}

/** Normalize an absolute folder path for cloud-root comparison; returns `undefined` if relative, NUL, or contains `..`. */
function normalizeAbsoluteFolder(folder: string): string | undefined {
  return canonicalPosixPath(folder);
}

/** A stand-in selected for one turn on this computer (never written back to the role). */
export interface StandIn {
  key: string;
  config: ModelConfig;
  wantedLabel: string;
  standInLabel: string;
  runModel: string;
}

/** Which pod can run what, and where a folder of one pod is on this one. */
export class Computers {
  constructor(private readonly deps: {
    core: HelmCore;
    /** Whether this pod can run a turn with `config` now. */
    canRun: (config: ModelConfig) => boolean;
    /** Whether this pod can run `config` as a stand-in (defaults to `canRun`; requires verified sign-in in real daemons). */
    canStandIn?: (config: ModelConfig) => boolean;
    /** What this pod advertises to other pods (defaults to `canRun`; witholds unverified harnesses until checked). */
    canPublish?: (config: ModelConfig) => boolean;
    /** Cached models reported by a local ACP harness probe, if known. */
    knownModels?: (preset: Harness) => readonly string[] | undefined;
    /** This pod's Cloud folder, while it is synced. */
    cloudFolder: () => string | undefined;
    /** Explicit Cloud folder path chosen in Helm's settings / env on this computer (for the Cloud-root allowlist). */
    configuredCloudFolder?: () => string | undefined;
    /** Whether `podId` is a known computer (Hub peer list / continuity / mesh). Unknown pods' `run_pod.*` rows count for nothing. */
    knownPod?: (podId: string) => boolean;
    /** This pod is a container in the cloud. */
    alwaysOn: boolean;
  }) {}

  /** Tell the other pods, when something changed. */
  publish(): void {
    const { core } = this.deps;
    const own = this.own();
    const key = COMPUTER_PREFIX + core.podId;
    if (JSON.stringify(core.settings.get(key, null)) !== JSON.stringify(own)) core.settings.set(key, own);
  }

  /** The pods that do not sleep. */
  alwaysOn(): string[] {
    const ids = Object.keys(this.deps.core.settings.list(COMPUTER_PREFIX)).map((key) => key.slice(COMPUTER_PREFIX.length));
    return ids.filter((podId) => this.computer(podId)?.alwaysOn);
  }

  /** The owner lets the pod run agents, and it has the exact harness of `role` and its folder (and has not already failed this pair). */
  canRun(podId: string, role: AgentRole, tried?: Iterable<string>): boolean {
    if (this.deps.core.getRunPlacement().off.some((off) => off === podId)) return false;
    const config = configOn(podId, role);
    const triedSet = toTriedSet(tried);
    if (triedSet?.has(triedPair(podId, harnessKey(config)))) return false;
    return this.hasFolder(podId, role, config) && this.podHasExact(podId, config);
  }

  /** The best untried stand-in harness key `podId` can run for `role`, or `undefined` when off, missing its folder, disallowed, or no signed-in AI. */
  standInKeyFor(podId: string, role: AgentRole, tried?: Iterable<string>): string | undefined {
    if (this.deps.core.getRunPlacement().off.some((off) => off === podId)) return undefined;
    const config = configOn(podId, role);
    const folderAvailable = this.hasFolder(podId, role, config);
    if (!allowsStandIn(config) || !folderAvailable) return undefined;
    const triedSet = toTriedSet(tried);
    const effective = { ...role, modelConfig: config };
    return standInOrder(config, { folderAvailable }).find(
      (key) => !triedSet?.has(triedPair(podId, key)) && canStandInFor(effective, key, { folderAvailable }) && this.podHasKey(podId, config, key),
    );
  }

  /**
   * How well `podId` matches `role`: `0` for the exact harness, `1..N` for its best untried stand-in in preference order,
   * or `undefined` when it cannot run `role` at all (off, missing folder, custom command without exact binary, all pairs tried, or no signed-in AI).
   */
  tierOf(podId: string, role: AgentRole, tried?: Iterable<string>): number | undefined {
    if (this.deps.core.getRunPlacement().off.some((off) => off === podId)) return undefined;
    const config = configOn(podId, role);
    const folderAvailable = this.hasFolder(podId, role, config);
    if (!folderAvailable) return undefined;
    const triedSet = toTriedSet(tried);
    if (!triedSet?.has(triedPair(podId, harnessKey(config))) && this.podHasExact(podId, config)) return 0;
    if (!allowsStandIn(config)) return undefined;
    const effective = { ...role, modelConfig: config };
    const idx = standInOrder(config, { folderAvailable }).findIndex(
      (key) => !triedSet?.has(triedPair(podId, key)) && canStandInFor(effective, key, { folderAvailable }) && this.podHasKey(podId, config, key),
    );
    return idx >= 0 ? idx + 1 : undefined;
  }

  /** True when `podId` can run `role` either directly or through a stand-in. */
  canRunAny(podId: string, role: AgentRole, tried?: Iterable<string>): boolean {
    return this.tierOf(podId, role, tried) !== undefined;
  }

  /** Among `podIds`, all pods achieving the best (lowest) tier for `role`. */
  bestCandidates(podIds: readonly string[], role: AgentRole, tried?: Iterable<string>): { tier: number; podIds: string[] } | undefined {
    const triedSet = toTriedSet(tried);
    let bestTier: number | undefined;
    let best: string[] = [];
    for (const podId of podIds) {
      const tier = this.tierOf(podId, role, triedSet);
      if (tier === undefined) continue;
      if (bestTier === undefined || tier < bestTier) {
        bestTier = tier;
        best = [podId];
      } else if (tier === bestTier) {
        best.push(podId);
      }
    }
    return bestTier === undefined ? undefined : { tier: bestTier, podIds: best };
  }

  /** Among `podIds`, all pods achieving the best untried stand-in tier for `role` (ignoring the exact harness). */
  bestStandInCandidates(podIds: readonly string[], role: AgentRole, tried?: Iterable<string>): { tier: number; podIds: string[] } | undefined {
    const triedSet = toTriedSet(tried);
    let bestTier: number | undefined;
    let best: string[] = [];
    for (const podId of podIds) {
      if (this.deps.core.getRunPlacement().off.some((off) => off === podId)) continue;
      const config = configOn(podId, role);
      const folderAvailable = this.hasFolder(podId, role, config);
      if (!allowsStandIn(config) || !folderAvailable) continue;
      const effective = { ...role, modelConfig: config };
      const idx = standInOrder(config, { folderAvailable }).findIndex(
        (key) => !triedSet?.has(triedPair(podId, key)) && canStandInFor(effective, key, { folderAvailable }) && this.podHasKey(podId, config, key),
      );
      if (idx < 0) continue;
      const tier = idx + 1;
      if (bestTier === undefined || tier < bestTier) {
        bestTier = tier;
        best = [podId];
      } else if (tier === bestTier) {
        best.push(podId);
      }
    }
    return bestTier === undefined ? undefined : { tier: bestTier, podIds: best };
  }

  /**
   * Stand-in config for running `role` on `podId` when `podId` lacks the exact harness (or already failed it for this turn).
   * Re-verifies {@link canStandInFor} independently on the taking computer with its own folder check.
   */
  resolveStandIn(podId: string, role: AgentRole, tried?: Iterable<string>): StandIn | undefined {
    const triedSet = toTriedSet(tried);
    if (this.canRun(podId, role, triedSet)) return undefined;
    const key = this.standInKeyFor(podId, role, triedSet);
    if (!key) return undefined;
    const base = configOn(podId, role);
    const cwd = base.acpCwd && podId === this.deps.core.podId ? this.folderHere(base.acpCwd, role) : base.acpCwd;
    const folderAvailable = !base.acpCwd || (podId === this.deps.core.podId ? Boolean(cwd) : this.hasFolder(podId, role, base));
    const effective = { ...role, modelConfig: { ...base, ...(cwd ? { acpCwd: cwd } : {}) } };
    if (!canStandInFor(effective, key, { folderAvailable })) return undefined;
    const config = standInConfig(effective.modelConfig, key, this.deps.knownModels);
    return {
      key,
      config,
      wantedLabel: modelConfigLabel(base) ?? harnessKeyLabel(harnessKey(base)),
      standInLabel: harnessKeyLabel(key),
      runModel: standInRunModel(config),
    };
  }

  /** `role` with its folder as it is called on this pod. */
  roleHere(role: AgentRole): AgentRole {
    const { podId } = this.deps.core;
    const { acpCwd } = configOn(podId, role);
    const here = acpCwd && this.folderHere(acpCwd, role);
    if (!here || here === acpCwd) return role;
    return { ...role, podOverrides: { ...role.podOverrides, [podId]: { ...role.podOverrides?.[podId], acpCwd: here } } } as AgentRole;
  }

  /** Ephemeral copy of `role` configured to run one turn with `standIn` on this pod (the saved role is untouched). */
  roleWithStandIn(role: AgentRole, standIn: StandIn): AgentRole {
    const { podId } = this.deps.core;
    const otherOverrides = role.podOverrides
      ? Object.fromEntries(Object.entries(role.podOverrides).filter(([id]) => id !== podId))
      : undefined;
    const podOverrides = standIn.config.provider === "acp" && standIn.config.acpCwd
      ? { ...otherOverrides, [podId]: { acpCwd: standIn.config.acpCwd } }
      : otherOverrides && Object.keys(otherOverrides).length ? otherOverrides : undefined;
    return { ...role, modelConfig: standIn.config, ...(podOverrides ? { podOverrides } : { podOverrides: undefined }) };
  }

  private localCloudOptions(): CloudRootOptions {
    const configured = this.deps.configuredCloudFolder?.();
    return {
      ...(configured ? { allowedRoots: [configured] } : {}),
      containerWorkspace: this.deps.alwaysOn,
    };
  }

  private peerCloudOptions(computer: Computer): CloudRootOptions {
    return {
      remotePeer: true,
      containerWorkspace: computer.alwaysOn === true,
    };
  }

  private folderSenderOf(role: AgentRole, targetPodId: string): string | undefined {
    // A pod-specific override belongs to that pod; otherwise the pod that authored `role.modelConfig` owns its `acpCwd`.
    if (role.podOverrides?.[targetPodId]?.acpCwd) return targetPodId;
    return this.deps.core.roles.authorOf(role.id);
  }

  private hasFolder(podId: string, role: AgentRole, config: ModelConfig): boolean {
    if (!config.acpCwd) return true;
    if (podId === this.deps.core.podId) return !!this.folderHere(config.acpCwd, role);
    const computer = this.computer(podId);
    if (!computer) return false;
    if (computer.folders.includes(config.acpCwd)) return true;
    const peerCloud = isValidCloudRoot(computer.cloudFolder, resolveHomeDir(), this.peerCloudOptions(computer));
    if (!peerCloud) return false;
    const senderPodId = this.folderSenderOf(role, podId);
    return this.inCloudOfSender(config.acpCwd, senderPodId) !== undefined;
  }

  private podHasExact(podId: string, config: ModelConfig): boolean {
    if (podId === this.deps.core.podId) return this.deps.canRun(config);
    return !!this.computer(podId)?.harnesses.includes(harnessKey(config));
  }

  private podHasKey(podId: string, config: ModelConfig, key: string): boolean {
    if (podId === this.deps.core.podId) {
      const check = this.deps.canStandIn ?? this.deps.canRun;
      return check(standInConfig(config, key, this.deps.knownModels));
    }
    return !!this.computer(podId)?.harnesses.includes(key);
  }

  private folderHere(folder: string, role: AgentRole): string | undefined {
    const normalized = normalizeAbsoluteFolder(folder);
    if (!normalized) return undefined;
    if (existsSync(folder)) return folder;
    const localOpts = this.localCloudOptions();
    const cloud = isValidCloudRoot(this.deps.cloudFolder(), resolveHomeDir(), localOpts);
    if (!cloud) return undefined;
    const senderPodId = this.folderSenderOf(role, this.deps.core.podId);
    const inside = this.inCloudOfSender(normalized, senderPodId);
    return inside !== undefined ? resolveInsideCloudRoot(cloud, inside, resolveHomeDir(), localOpts) : undefined;
  }

  /**
   * Relative path of `folder` inside the SENDING computer's own Cloud folder.
   * Only succeeds when the sending computer's own self-authored record declares a valid `cloudFolder`
   * AND lists `folder` among its own folders inside that `cloudFolder` — never by another peer's `cloudFolder`.
   */
  private inCloudOfSender(folder: string, senderPodId: string | undefined): string | undefined {
    if (!senderPodId) return undefined;
    const path = normalizeAbsoluteFolder(folder);
    if (!path) return undefined;
    const sender = senderPodId === this.deps.core.podId ? this.own() : this.computer(senderPodId);
    if (!sender) return undefined;
    const rootOpts = senderPodId === this.deps.core.podId ? this.localCloudOptions() : this.peerCloudOptions(sender);
    const root = isValidCloudRoot(sender.cloudFolder, resolveHomeDir(), rootOpts);
    if (!root) return undefined;
    const ci = isCaseInsensitiveDisk(root);
    const same = (a: string, b: string) => (ci ? a.toLowerCase() === b.toLowerCase() : a === b);
    // Sending computer must itself confirm this folder exists on it (its own folder inside its own Cloud folder).
    const senderHasFolder = sender.folders.some((f) => {
      const nf = normalizeAbsoluteFolder(f);
      return nf !== undefined && same(nf, path);
    });
    if (!senderHasFolder) return undefined;
    if (same(path, root)) return "";
    const pCmp = ci ? path.toLowerCase() : path;
    const rCmp = ci ? root.toLowerCase() : root;
    if (pCmp.startsWith(`${rCmp}/`)) {
      const rel = path.slice(root.length + 1);
      if (!rel.split("/").some((p) => !p || p === "." || p === "..")) return rel;
    }
    return undefined;
  }

  private isKnownPod(podId: string): boolean {
    if (podId === this.deps.core.podId) return true;
    if (this.deps.core.mesh.listPods().pods.some((p) => p.id === podId)) return true;
    return this.deps.knownPod?.(podId) === true;
  }

  private computer(podId: string): Computer | undefined {
    if (!this.isKnownPod(podId)) return undefined;
    const key = COMPUTER_PREFIX + podId;
    if (this.deps.core.settings.authorOf(key) !== podId) return undefined;
    return Computer.safeParse(this.deps.core.settings.get(key, undefined)).data;
  }

  private own(): Computer {
    const { core, canRun, canPublish = canRun, cloudFolder, alwaysOn } = this.deps;
    const configs = core.listRoles().map((role) => configOn(core.podId, role));
    const cloud = isValidCloudRoot(cloudFolder(), resolveHomeDir(), this.localCloudOptions());
    return {
      harnesses: [...new Set([...COMMON_HARNESSES, ...configs].filter(canPublish).map(harnessKey))].sort(),
      ...(cloud && { cloudFolder: cloud }),
      folders: [...new Set(configs.flatMap((c) => (c.acpCwd && existsSync(c.acpCwd) ? [c.acpCwd] : [])))].sort(),
      ...(alwaysOn && { alwaysOn }),
    };
  }
}

const configOn = (podId: string, role: AgentRole): ModelConfig => ({ ...role.modelConfig, ...role.podOverrides?.[podId] }) as ModelConfig;

/** Said even when no agent uses them yet: the owner may switch the agent while this pod is away. */
const COMMON_HARNESSES = [
  ...(["claude-acp", "codex-acp", "gemini-acp", "antigravity-acp", "opencode"] as const).map((acpPreset) => ({ provider: "acp", model: "default", acpPreset })),
  ...(["anthropic", "openai", "gemini", "openrouter"] as const).map((provider) => ({ provider, model: "default" })),
] as ModelConfig[];

/** The program behind a preset. Its adapter through `npx` does not count: without the program nobody is signed in. */
const PROGRAMS: Partial<Record<AcpPreset, string>> = { "claude-acp": "claude", "codex-acp": "codex" };

/** Whether this pod can run a turn with `config`. `harnesses`: what it found out about them, once it did. */
export function harnessRuns(config: ModelConfig, on: {
  env: Env;
  llm: Pick<LlmRouter, "canServe">;
  harnesses?: readonly PodHarness[];
  refused?: (preset: Exclude<AcpPreset, "custom">) => boolean;
  /** True when the Hub can back `preset`, so a refused own login does not disable it. */
  viaHub?: (preset: Exclude<AcpPreset, "custom">) => boolean;
}): boolean {
  if (config.provider !== "acp") return on.llm.canServe(config);
  const preset = config.acpPreset ?? "custom";
  // Installed is not enough: somebody has to be signed in.
  if (!config.acpCommand && preset !== "custom") {
    if (on.harnesses) return on.harnesses.some((h) => h.preset === preset);
    if (on.refused?.(preset) && !on.viaHub?.(preset)) return false;
  }
  const programs = config.acpCommand ? [config.acpCommand] : preset === "custom" ? [] : [PROGRAMS[preset], ACP_PRESETS[preset].command];
  return programs.some((program) => program && findExecutable(program, on.env));
}
