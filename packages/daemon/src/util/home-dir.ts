import { homedir } from "node:os";

/**
 * The ONE function in `packages/daemon` that resolves a home folder.
 * Prefers `env.HOME` / `env.USERPROFILE` from the daemon's env before falling back to `os.homedir()`.
 */
export function resolveHomeDir(env: Readonly<Record<string, string | undefined>> = process.env): string {
  const fromEnv = env.HOME?.trim() || env.USERPROFILE?.trim();
  return fromEnv || homedir();
}
