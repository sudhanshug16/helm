import type { HelmCore } from "@helm/core";
import { ACP_PRESETS, type AcpPreset, type AgentRole, type ModelConfig, type PodHarness } from "@helm/protocol";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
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

/** Which pod can run what, and where a folder of one pod is on this one. */
export class Computers {
  constructor(private readonly deps: {
    core: HelmCore;
    /** Whether this pod can run a turn with `config` now. */
    canRun: (config: ModelConfig) => boolean;
    /** What this pod advertises to other pods (defaults to `canRun`; witholds unverified harnesses until checked). */
    canPublish?: (config: ModelConfig) => boolean;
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

  /** The owner lets the pod run agents, and it has the harness of `role` and its folder. */
  canRun(podId: string, role: AgentRole): boolean {
    if (this.deps.core.getRunPlacement().off.some((off) => off === podId)) return false;
    const config = configOn(podId, role);
    if (podId === this.deps.core.podId) return this.deps.canRun(config) && (!config.acpCwd || !!this.folderHere(config.acpCwd));
    const computer = this.computer(podId);
    if (!computer?.harnesses.includes(harnessKey(config))) return false;
    return !config.acpCwd || computer.folders.includes(config.acpCwd) || (!!computer.cloudFolder && this.inCloud(config.acpCwd) !== undefined);
  }

  /** `role` with its folder as it is called on this pod. */
  roleHere(role: AgentRole): AgentRole {
    const { podId } = this.deps.core;
    const { acpCwd } = configOn(podId, role);
    const here = acpCwd && this.folderHere(acpCwd);
    if (!here || here === acpCwd) return role;
    return { ...role, podOverrides: { ...role.podOverrides, [podId]: { ...role.podOverrides?.[podId], acpCwd: here } } } as AgentRole;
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
}): boolean {
  if (config.provider !== "acp") return on.llm.canServe(config);
  const preset = config.acpPreset ?? "custom";
  // Installed is not enough: somebody has to be signed in.
  if (!config.acpCommand && preset !== "custom") {
    if (on.harnesses) return on.harnesses.some((h) => h.preset === preset);
    if (on.refused?.(preset)) return false;
  }
  const programs = config.acpCommand ? [config.acpCommand] : preset === "custom" ? [] : [PROGRAMS[preset], ACP_PRESETS[preset].command];
  return programs.some((program) => program && findExecutable(program, on.env));
}
