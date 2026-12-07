import { ACP_PRESETS, type AcpPreset, type AcpPresetSpec, type ModelConfig } from "@helm/protocol";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export { ACP_PRESETS, type AcpPresetSpec };

export type Env = Record<string, string | undefined>;

/** Install locations searched in addition to PATH (daemons often start with a minimal PATH). */
export function knownLocations(env: Env): string[] {
  const home = env.HOME || homedir();
  return [
    join(home, ".local", "bin"),
    join(home, ".bun", "bin"),
    join(home, ".npm-global", "bin"),
    join(home, ".opencode", "bin"),
    join(home, ".cargo", "bin"),
    join(home, ".volta", "bin"),
    "/usr/local/bin",
    "/opt/homebrew/bin",
  ];
}

const isExecutableFile = (p: string): boolean => {
  try {
    const st = statSync(p);
    return st.isFile() && (process.platform === "win32" || (st.mode & 0o111) !== 0);
  } catch {
    return false;
  }
};

/** Resolve a command to an absolute path via PATH, then known locations. */
export function findExecutable(command: string, env: Env): { path: string; source: "path" | "known_location" } | undefined {
  if (isAbsolute(command) || command.includes("/")) return isExecutableFile(command) ? { path: command, source: "path" } : undefined;
  const exts = process.platform === "win32" ? ["", ".exe", ".cmd", ".bat"] : [""];
  const search = (dirs: string[]) => {
    for (const dir of dirs) {
      if (!dir) continue;
      for (const ext of exts) {
        const p = join(dir, command + ext);
        if (isExecutableFile(p)) return p;
      }
    }
    return undefined;
  };
  const onPath = search((env.PATH ?? "").split(delimiter));
  if (onPath) return { path: onPath, source: "path" };
  const known = search(knownLocations(env).filter((d) => existsSync(d)));
  return known ? { path: known, source: "known_location" } : undefined;
}

export interface AcpLaunch {
  command: string;
  args: string[];
  cwd: string;
  label: string;
  preset: AcpPreset;
}

/**
 * Turn an `acp` ModelConfig into a concrete process launch. An explicit
 * `acpCommand` wins; otherwise the preset's binary is used, falling back to
 * `npx -y <package>` for presets that publish one.
 */
export function resolveAcpLaunch(config: ModelConfig, env: Env, defaultCwd = process.cwd()): AcpLaunch {
  if (config.provider !== "acp") throw new Error(`not an acp model config (${config.provider})`);
  const preset: AcpPreset = config.acpPreset ?? "custom";
  const spec = preset === "custom" ? undefined : ACP_PRESETS[preset];
  const cwd = config.acpCwd ?? defaultCwd;
  if (config.acpCommand) {
    const found = findExecutable(config.acpCommand, env);
    return {
      command: found?.path ?? config.acpCommand,
      args: config.acpArgs ?? (spec && spec.command === config.acpCommand ? spec.args : []),
      cwd,
      label: spec?.label ?? config.acpCommand,
      preset,
    };
  }
  if (!spec) throw new Error("acp provider requires acpCommand or a non-custom acpPreset");
  const found = findExecutable(spec.command, env);
  if (found) return { command: found.path, args: config.acpArgs ?? spec.args, cwd, label: spec.label, preset };
  if (spec.npxPackage) {
    const npx = findExecutable("npx", env);
    if (npx) return { command: npx.path, args: ["-y", spec.npxPackage, ...(config.acpArgs ?? spec.args)], cwd, label: spec.label, preset };
  }
  throw new Error(`${spec.label}: \`${spec.command}\` was not found on PATH${spec.npxPackage ? " and npx is unavailable" : ""}`);
}
