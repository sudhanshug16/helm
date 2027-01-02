import type { HelmCore } from "@helm/core";
import {
  ACP_DEFAULT_MODEL,
  ACP_PRESETS,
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
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { Harness } from "../acp/access";
import { findExecutable, type Env } from "../acp/presets";
import type { LlmRouter } from "../llm/router";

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
  "api:gemini": ["gemini-acp", "antigravity-acp"],
  "claude-acp": ["api:anthropic"],
  "api:anthropic": ["claude-acp"],
  "codex-acp": ["api:openai"],
  "api:openai": ["codex-acp"],
};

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

/** Custom ACP commands get no stand-in: they wait for a computer that has that command. */
export const allowsStandIn = (config: ModelConfig): boolean =>
  !(config.provider === "acp" && (Boolean(config.acpCommand) || (config.acpPreset ?? "custom") === "custom"));

/** Stand-in harness keys for `config`, best first: same model family, then claude-acp, codex-acp, opencode, other ACP, then api:* providers. */
export function standInOrder(config: ModelConfig): string[] {
  if (!allowsStandIn(config)) return [];
  const exact = harnessKey(config);
  const family = FAMILY_ORDER[exact] ?? [];
  return [...new Set([...family, ...GENERAL_STAND_IN_ORDER])].filter((key) => key !== exact);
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
    ...(original.acpCwd && { acpCwd: original.acpCwd }),
  } as ModelConfig;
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

  /** The owner lets the pod run agents, and it has the exact harness of `role` and its folder. */
  canRun(podId: string, role: AgentRole): boolean {
    if (this.deps.core.getRunPlacement().off.some((off) => off === podId)) return false;
    const config = configOn(podId, role);
    return this.hasFolder(podId, config) && this.podHasExact(podId, config);
  }

  /** The best stand-in harness key `podId` can run for `role`, or `undefined` when off, missing its folder, custom command, or no signed-in AI. */
  standInKeyFor(podId: string, role: AgentRole): string | undefined {
    if (this.deps.core.getRunPlacement().off.some((off) => off === podId)) return undefined;
    const config = configOn(podId, role);
    if (!allowsStandIn(config) || !this.hasFolder(podId, config)) return undefined;
    return standInOrder(config).find((key) => this.podHasKey(podId, config, key));
  }

  /**
   * How well `podId` matches `role`: `0` for the exact harness, `1..N` for its best stand-in in preference order,
   * or `undefined` when it cannot run `role` at all (off, missing folder, custom command without exact binary, or no signed-in AI).
   */
  tierOf(podId: string, role: AgentRole): number | undefined {
    if (this.deps.core.getRunPlacement().off.some((off) => off === podId)) return undefined;
    const config = configOn(podId, role);
    if (!this.hasFolder(podId, config)) return undefined;
    if (this.podHasExact(podId, config)) return 0;
    if (!allowsStandIn(config)) return undefined;
    const idx = standInOrder(config).findIndex((key) => this.podHasKey(podId, config, key));
    return idx >= 0 ? idx + 1 : undefined;
  }

  /** True when `podId` can run `role` either directly or through a stand-in. */
  canRunAny(podId: string, role: AgentRole): boolean {
    return this.tierOf(podId, role) !== undefined;
  }

  /** Among `podIds`, all pods achieving the best (lowest) tier for `role`. */
  bestCandidates(podIds: readonly string[], role: AgentRole): { tier: number; podIds: string[] } | undefined {
    let bestTier: number | undefined;
    let best: string[] = [];
    for (const podId of podIds) {
      const tier = this.tierOf(podId, role);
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

  /** Among `podIds`, all pods achieving the best stand-in tier for `role` (ignoring the exact harness). */
  bestStandInCandidates(podIds: readonly string[], role: AgentRole): { tier: number; podIds: string[] } | undefined {
    let bestTier: number | undefined;
    let best: string[] = [];
    for (const podId of podIds) {
      if (this.deps.core.getRunPlacement().off.some((off) => off === podId)) continue;
      const config = configOn(podId, role);
      if (!allowsStandIn(config) || !this.hasFolder(podId, config)) continue;
      const idx = standInOrder(config).findIndex((key) => this.podHasKey(podId, config, key));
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

  /** Stand-in config for running `role` on `podId` when `podId` lacks the exact harness. Undefined when exact runs or no stand-in applies. */
  resolveStandIn(podId: string, role: AgentRole): StandIn | undefined {
    if (this.canRun(podId, role)) return undefined;
    const key = this.standInKeyFor(podId, role);
    if (!key) return undefined;
    const base = configOn(podId, role);
    const cwd = base.acpCwd && podId === this.deps.core.podId ? this.folderHere(base.acpCwd) : base.acpCwd;
    const config = standInConfig({ ...base, ...(cwd ? { acpCwd: cwd } : {}) }, key, this.deps.knownModels);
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
    const here = acpCwd && this.folderHere(acpCwd);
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

  private hasFolder(podId: string, config: ModelConfig): boolean {
    if (!config.acpCwd) return true;
    if (podId === this.deps.core.podId) return !!this.folderHere(config.acpCwd);
    const computer = this.computer(podId);
    return !!computer && (computer.folders.includes(config.acpCwd) || (!!computer.cloudFolder && this.inCloud(config.acpCwd) !== undefined));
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

  private folderHere(folder: string): string | undefined {
    if (existsSync(folder)) return folder;
    const cloud = this.deps.cloudFolder();
    const inside = this.inCloud(folder);
    return cloud && inside !== undefined ? join(cloud, inside) : undefined;
  }

  /** The path of `folder` inside the Cloud folder of whichever pod it belongs to. */
  private inCloud(folder: string): string | undefined {
    const path = folder.replaceAll("\\", "/");
    for (const id of Object.keys(this.deps.core.settings.list(COMPUTER_PREFIX))) {
      const root = this.computer(id.slice(COMPUTER_PREFIX.length))?.cloudFolder?.replaceAll("\\", "/").replace(/\/+$/, "");
      if (root && (path === root || path.startsWith(`${root}/`))) return path.slice(root.length + 1);
    }
    return undefined;
  }

  private computer(podId: string): Computer | undefined {
    return Computer.safeParse(this.deps.core.settings.get(COMPUTER_PREFIX + podId, undefined)).data;
  }

  private own(): Computer {
    const { core, canRun, canPublish = canRun, cloudFolder, alwaysOn } = this.deps;
    const configs = core.listRoles().map((role) => configOn(core.podId, role));
    const cloud = cloudFolder();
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
