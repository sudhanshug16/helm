import { ACP_DEFAULT_MODEL, DEFAULT_FLAGSHIP_MODEL, type AcpAgentInfo, type AcpPreset, type ModelConfig } from "@helm/protocol";
import { findExecutable, type Env } from "../acp/presets";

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
