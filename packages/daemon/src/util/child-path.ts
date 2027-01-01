/**
 * PATH for processes the daemon spawns (ACP harnesses, user CLIs, MCP servers).
 *
 * A GUI-launched app (Finder/Dock/Spotlight) or a launchd service on macOS
 * starts with the stripped `/usr/bin:/bin:/usr/sbin:/sbin`. Binaries resolved
 * from known install locations (`/opt/homebrew/bin/npx`) then fail as soon as
 * they re-resolve a sibling runtime: `#!/usr/bin/env node` exits 127 because
 * `node` is not on PATH. Every child gets the launched binary's own directory
 * (before the system's), the inherited PATH, then standard package-manager /
 * user tool dirs.
 */
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { posix, win32 } from "node:path";

/** Homebrew / system prefixes appended on POSIX when missing (harmless if absent). */
const POSIX_PREFIX_DIRS = ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/usr/local/sbin"];
const POSIX_SYSTEM_DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
/** Per-user tool dirs (relative to HOME), added only when they exist. */
const HOME_TOOL_DIRS = [
  ".local/bin",
  ".bun/bin",
  ".volta/bin",
  ".asdf/shims",
  ".mise/shims",
  ".local/share/mise/shims",
  ".cargo/bin",
  "go/bin",
  ".npm-global/bin",
  ".opencode/bin",
];
/** Version-manager install roots scanned for `node` only when no other dir already has it. */
const NODE_VERSION_ROOTS: { root: string; bin: string }[] = [
  { root: ".nvm/versions/node", bin: "bin" },
  { root: ".fnm/node-versions", bin: "installation/bin" },
  { root: ".local/share/fnm/node-versions", bin: "installation/bin" },
  { root: "Library/Application Support/fnm/node-versions", bin: "installation/bin" },
];

const versionKey = (name: string): number[] => (name.match(/\d+/g) ?? []).map(Number);
const compareVersionsDesc = (a: string, b: string): number => {
  const ka = versionKey(a);
  const kb = versionKey(b);
  for (let i = 0; i < Math.max(ka.length, kb.length); i++) {
    const d = (kb[i] ?? -1) - (ka[i] ?? -1);
    if (d) return d;
  }
  return 0;
};

/** `bin` dir of the newest nvm/fnm-installed node under `home`, if any. */
function newestManagedNodeBin(home: string): string | undefined {
  for (const { root, bin } of NODE_VERSION_ROOTS) {
    const base = posix.join(home, root);
    let names: string[];
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    for (const name of names.sort(compareVersionsDesc)) {
      const dir = posix.join(base, name, bin);
      if (existsSync(posix.join(dir, "node"))) return dir;
    }
  }
  return undefined;
}

/**
 * Child-process PATH, deduplicated in priority order:
 * 1. `dirname(command)` when `command` is absolute (sibling runtimes like `node` next to `npx`), unless `basePath` already has it
 *    before the system dirs. An agent's shell inherits this, so an order the owner or the Cloud Pod's image chose stays as it is;
 *    Helm.app opened from the Dock gives helmd launchd's system dirs first, and there Homebrew's `npx` has to find Homebrew's `python3`,
 * 2. every entry of `basePath`,
 * 3. on POSIX: Homebrew/local prefixes, existing per-user tool dirs, the newest nvm/fnm node
 *    (only if no dir so far contains `node`), and the system dirs.
 * Windows gets only the first two.
 */
export function buildChildPath(
  basePath: string | undefined,
  command?: string,
  platform: NodeJS.Platform = process.platform,
  home: string | undefined = homedir(),
  options?: { prefixDirs?: readonly string[] },
): string {
  const p = platform === "win32" ? win32 : posix;
  const dirs: string[] = [];
  const seen = new Set<string>();
  const key = (dir: string) => (platform === "win32" ? dir.toLowerCase() : dir);
  const add = (dir: string | undefined) => {
    if (!dir || seen.has(key(dir))) return;
    seen.add(key(dir));
    dirs.push(dir);
  };
  const inherited = (basePath ?? "").split(p.delimiter);
  if (command && p.isAbsolute(command)) {
    const own = p.dirname(command);
    const at = inherited.findIndex((dir) => key(dir) === key(own));
    const isSystem = (dir: string) => POSIX_SYSTEM_DIRS.includes(dir);
    if (at < 0 || (!isSystem(own) && inherited.slice(0, at).some(isSystem))) add(own);
  }
  for (const dir of inherited) add(dir);
  if (platform === "win32") return dirs.join(p.delimiter);

  for (const dir of options?.prefixDirs ?? POSIX_PREFIX_DIRS) add(dir);
  if (home) {
    for (const rel of HOME_TOOL_DIRS) {
      const dir = posix.join(home, rel);
      if (existsSync(dir)) add(dir);
    }
    if (!dirs.some((dir) => existsSync(posix.join(dir, "node")))) add(newestManagedNodeBin(home));
  }
  for (const dir of POSIX_SYSTEM_DIRS) add(dir);
  return dirs.join(p.delimiter);
}

/** Name of the PATH variable in `env` (Windows env keys are case-insensitive: `Path`). */
function pathKey(env: Record<string, string | undefined>, platform: NodeJS.Platform): string {
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "Path";
}

/**
 * Copy of `env` (undefined values dropped) whose PATH is enriched for spawning
 * `command`. Pass `env.HOME` through so tests and per-pod HOME overrides apply.
 */
export function childEnv(
  env: Record<string, string | undefined>,
  command?: string,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const out = Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>;
  const key = pathKey(out, platform);
  out[key] = buildChildPath(out[key], command, platform, out.HOME || out.USERPROFILE || homedir());
  return out;
}
