import { ACP_PRESETS, type AcpAgentInfo, type AcpPreset } from "@helm/protocol";
import { childEnv } from "../util/child-path";
import { findExecutable, type Env } from "./presets";

export interface DiscoverOptions {
  env: Env;
  /** Probe `--version` on installed binaries (default true). */
  probeVersions?: boolean;
  versionTimeoutMs?: number;
}

/** Run `<bin> --version` with a hard timeout; returns the first version-looking token. */
export async function probeVersion(path: string, env: Env, timeoutMs = 4000): Promise<string | undefined> {
  try {
    const proc = Bun.spawn([path, "--version"], {
      env: childEnv(env, path),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    const text = `${out}\n${err}`;
    return text.match(/\bv?(\d+\.\d+\.\d+(?:[-+][\w.]+)?)\b/)?.[1];
  } catch {
    return undefined;
  }
}

/**
 * Detect ACP-capable harnesses on this pod: each preset's binary on PATH or
 * in a known install location, plus `npx` fallbacks for adapters published
 * to npm (runnable without a global install, downloaded on first use).
 */
export async function discoverAcpAgents(opts: DiscoverOptions): Promise<AcpAgentInfo[]> {
  const { env } = opts;
  const npx = findExecutable("npx", env);
  const entries = Object.entries(ACP_PRESETS) as [Exclude<AcpPreset, "custom">, (typeof ACP_PRESETS)[keyof typeof ACP_PRESETS]][];
  return Promise.all(
    entries.map(async ([preset, spec]): Promise<AcpAgentInfo> => {
      const found = findExecutable(spec.command, env);
      if (found) {
        const version = opts.probeVersions === false ? undefined : await probeVersion(found.path, env, opts.versionTimeoutMs);
        return {
          preset,
          label: spec.label,
          command: found.path,
          args: spec.args,
          installed: true,
          available: true,
          source: found.source,
          path: found.path,
          ...(version ? { version } : {}),
        };
      }
      if (spec.npxPackage && npx) {
        return {
          preset,
          label: spec.label,
          command: npx.path,
          args: ["-y", spec.npxPackage, ...spec.args],
          installed: false,
          available: true,
          source: "npx",
          note: `Runs ${spec.npxPackage} via npx (downloaded on first use).`,
        };
      }
      return {
        preset,
        label: spec.label,
        command: spec.command,
        args: spec.args,
        installed: false,
        available: false,
        source: "path",
        note: spec.npxPackage ? `Install \`${spec.command}\` or Node.js (npx) to use it.` : `\`${spec.command}\` not found.`,
      };
    }),
  );
}
