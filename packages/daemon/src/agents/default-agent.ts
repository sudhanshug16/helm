import { ACP_DEFAULT_MODEL, DEFAULT_FLAGSHIP_MODEL, DIRECT_PROVIDER_MODELS, PROVIDER_SUPPORTED_EFFORTS, type AcpAgentInfo, type AcpPreset, type ModelConfig } from "@helm/protocol";
import { findExecutable, type Env } from "../acp/presets";
import type { LlmRouter } from "../llm/router";

/** Harness preference for the seeded canonical Helm agent, best first. */
const PRESET_PREFERENCE: readonly Exclude<AcpPreset, "custom">[] = ["claude-acp", "codex-acp", "opencode", "gemini-acp", "antigravity-acp"];

/** Native CLIs whose login an npx-launched ACP adapter reuses. */
const NATIVE_CLI: Partial<Record<AcpPreset, string>> = { "claude-acp": "claude", "codex-acp": "codex" };

const acpModel = (acpPreset: Exclude<AcpPreset, "custom">): ModelConfig => ({ provider: "acp", model: ACP_DEFAULT_MODEL, acpPreset });

/**
 * Pick the canonical Helm agent's model from the harnesses on this pod (the owner can switch it later in the ModelSwitcher):
 * 1. an installed ACP harness binary (Claude Code, Codex, OpenCode, …);
 * 2. an npx-launched adapter when its native CLI (`claude` / `codex`) is installed, so the user's login is reused;
 * 3. otherwise the Anthropic API (`DEFAULT_FLAGSHIP_MODEL`).
 *
 * Only the preset is stored (no pod-specific path): the role replicates
 * across the mesh and each pod resolves the binary itself.
 */
export function chooseMainAgentModel(agents: readonly AcpAgentInfo[], env: Env): ModelConfig {
  const byPreset = new Map(agents.map((a) => [a.preset, a]));
  const installed = PRESET_PREFERENCE.find((p) => byPreset.get(p)?.installed);
  if (installed) return acpModel(installed);
  const viaNpx = PRESET_PREFERENCE.find((p) => {
    const cli = NATIVE_CLI[p];
    return !!cli && byPreset.get(p)?.available === true && !!findExecutable(cli, env);
  });
  if (viaNpx) return acpModel(viaNpx);
  return { ...DEFAULT_FLAGSHIP_MODEL };
}

/** Whose best model takes over, in this order, where the one Helm starts with can't be used. */
const STAND_INS = ["openai", "gemini", "openrouter"] as const;

/**
 * The model for a turn. Helm picks its first one before the computer has a Hub, and without a harness that is the
 * Anthropic API. A company's Hub may have only another vendor. So while that first pick is still set, a vendor that can
 * answer stands in where the Anthropic API can't. The saved model stays as it is: it syncs, and another computer of the
 * person may be able to use it. A model that somebody chose is never replaced.
 */
export async function modelForTurn(config: ModelConfig, llm: Pick<LlmRouter, "reach">): Promise<ModelConfig> {
  const { provider, model, apiKeyEnvOrRef, maxTokens } = DEFAULT_FLAGSHIP_MODEL;
  if (config.provider !== provider || config.model !== model || config.apiKeyEnvOrRef !== apiKeyEnvOrRef || config.baseUrl) return config;
  const effort = config.effort ?? DEFAULT_FLAGSHIP_MODEL.effort!;
  let later: ModelConfig | undefined;
  for (const candidate of [config, ...STAND_INS.map((p): ModelConfig => ({
    provider: p, model: DIRECT_PROVIDER_MODELS[p][0]!.id, effort: PROVIDER_SUPPORTED_EFFORTS[p].includes(effort) ? effort : "high", maxTokens,
  }))]) {
    const reach = await llm.reach(candidate);
    if (reach === "now") return candidate;
    if (reach === "later") later ??= candidate;
  }
  // Its refusal says what is wrong: a budget, a pause, a Hub that is away.
  return later ?? config;
}
