/**
 * Exposes the `helm` CLI binary bundled inside Helm Desktop (packaged `.deb` on Linux)
 * on the user's shell PATH via symlinks — never overwriting a foreign `helm` binary
 * (such as Kubernetes Helm) and never symlinking to an ephemeral AppImage `/tmp/.mount_*` path.
 */
import { accessSync, constants, lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { DesktopCliInstallStatus } from "../src/lib/desktop-bridge";

export type CliLinkState = "missing" | "same" | "helm" | "foreign";

export interface CliInstallOptions {
  /** Bundled `helmd` executable path. */
  binaryPath?: string;
  platform?: NodeJS.Platform;
  home?: string;
  systemBinDir?: string;
  userBinDir?: string;
  env?: NodeJS.ProcessEnv;
}

const isEphemeralMount = (filePath: string, env: NodeJS.ProcessEnv): boolean => {
  if (/^\/tmp\/\.mount_/i.test(filePath)) return true;
  const appDir = env.APPDIR?.trim();
  if (appDir && (filePath === appDir || filePath.startsWith(`${appDir.replace(/\/+$/, "")}/`))) return true;
  return false;
};

/**
 * Returns `binaryPath` only when it is a stable executable safe to symlink from a
 * persistent PATH directory (skips ephemeral Linux AppImage mounts).
 */
export function stableCliBinary(
  binaryPath: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!binaryPath || !isAbsolute(binaryPath)) return undefined;
  if (isEphemeralMount(binaryPath, env)) return undefined;
  try {
    const info = statSync(binaryPath);
    if (!info.isFile() || info.size === 0) return undefined;
    accessSync(binaryPath, constants.X_OK);
    return binaryPath;
  } catch {
    return undefined;
  }
}

/**
 * Classify an existing file/symlink at `linkPath` before touching it:
 * - `"missing"`: nothing exists at `linkPath`
 * - `"same"`: symlink already pointing to `targetPath`
 * - `"helm"`: symlink previously created by Helm (pointing to any `helmd` or `Helm.app/.../helmd`), safe to refresh
 * - `"foreign"`: regular file or symlink owned by another program (e.g. Kubernetes `helm`) — NEVER overwrite
 */
export function inspectCliLink(linkPath: string, targetPath?: string): CliLinkState {
  let st;
  try {
    st = lstatSync(linkPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "missing";
    return "foreign";
  }
  if (!st.isSymbolicLink()) return "foreign";
  let rawTarget: string;
  try {
    rawTarget = readlinkSync(linkPath);
  } catch {
    return "foreign";
  }
  const resolvedTarget = isAbsolute(rawTarget) ? rawTarget : resolve(dirname(linkPath), rawTarget);
  if (targetPath && (rawTarget === targetPath || resolvedTarget === targetPath)) {
    return "same";
  }
  const leaf = basename(rawTarget).toLowerCase();
  if (
    leaf === "helmd" ||
    /\.app\/Contents\/Resources\/bin\/helmd$/i.test(resolvedTarget) ||
    /\/Helm\/resources\/bin\/helmd$/i.test(resolvedTarget)
  ) {
    return "helm";
  }
  return "foreign";
}

function isWritableDir(dir: string): boolean {
  try {
    const st = statSync(dir);
    if (!st.isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Atomically create or update a symlink at `linkPath -> targetPath`, refusing to clobber foreign files. */
function atomicSymlink(
  linkPath: string,
  targetPath: string,
  createDir: boolean,
): "linked" | "already_linked" | "conflict" | "unwritable" {
  const state = inspectCliLink(linkPath, targetPath);
  if (state === "same") return "already_linked";
  if (state === "foreign") return "conflict";

  const dir = dirname(linkPath);
  if (createDir) {
    try {
      mkdirSync(dir, { recursive: true });
    } catch {
      return "unwritable";
    }
  } else if (!isWritableDir(dir)) {
    return "unwritable";
  }

  const tmp = join(dir, `.${basename(linkPath)}.helm-tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    symlinkSync(targetPath, tmp);
    renameSync(tmp, linkPath);
    return "linked";
  } catch {
    try { unlinkSync(tmp); } catch { /* ignore */ }
    return "unwritable";
  }
}

function resolveDirs(opts: CliInstallOptions): { platform: NodeJS.Platform; systemBinDir: string; userBinDir: string } {
  const platform = opts.platform ?? process.platform;
  const home = opts.home ?? homedir();
  const systemBinDir = opts.systemBinDir ?? "/usr/local/bin";
  const userBinDir = opts.userBinDir ?? join(home, ".local", "bin");
  return { platform, systemBinDir, userBinDir };
}

/** Inspect whether `helm` is already linked to the bundled CLI in `/usr/local/bin` and/or `~/.local/bin`. */
export function getCliInstallStatus(opts: CliInstallOptions = {}): DesktopCliInstallStatus {
  const { systemBinDir, userBinDir } = resolveDirs(opts);
  const binary = stableCliBinary(opts.binaryPath, opts.env);
  const systemLink = join(systemBinDir, "helm");
  const userLink = join(userBinDir, "helm");
  const systemState = inspectCliLink(systemLink, binary);
  const userState = inspectCliLink(userLink, binary);

  const linkedPaths: string[] = [];
  const inSystemPath = binary ? systemState === "same" : systemState === "helm";
  const inUserPath = binary ? userState === "same" : userState === "helm";
  if (inSystemPath) linkedPaths.push(systemLink);
  if (inUserPath && userLink !== systemLink) linkedPaths.push(userLink);

  const conflictPath = systemState === "foreign" ? systemLink : userState === "foreign" ? userLink : undefined;
  const installed = linkedPaths.length > 0;
  const installedPath = linkedPaths[0];

  if (!binary) {
    return {
      supported: false,
      installed,
      ...(installedPath ? { installedPath } : {}),
      linkedPaths,
      inSystemPath,
      ...(conflictPath ? { conflictPath } : {}),
      detail: "Install Helm Desktop via the system package to link the helm CLI.",
    };
  }

  let detail: string | undefined;
  if (inSystemPath) {
    detail = `Linked at ${systemLink}.`;
  } else if (conflictPath === systemLink) {
    detail = inUserPath
      ? `Linked at ${userLink}. Left existing ${systemLink} untouched (another program owns it).`
      : `Another program already owns ${systemLink} (for example Kubernetes Helm).`;
  } else if (inUserPath) {
    detail = `Linked at ${userLink}. Install in ${systemBinDir} to make helm available in every shell automatically.`;
  } else if (conflictPath === userLink) {
    detail = `Another program already owns ${userLink}.`;
  }

  return {
    supported: true,
    installed,
    ...(installedPath ? { installedPath } : {}),
    linkedPaths,
    binaryPath: binary,
    inSystemPath,
    ...(conflictPath ? { conflictPath } : {}),
    ...(detail ? { detail } : {}),
  };
}

/**
 * Silent, non-privileged startup install (runs when packaged Helm Desktop opens):
 * - Always links `~/.local/bin/helm` (and `~/.local/bin/helmd` if missing or already a Helm symlink).
 * - Links `/usr/local/bin/helm` (and `helmd`) too when `/usr/local/bin` already exists and is writable.
 * - Never prompts for admin privileges and never overwrites foreign binaries.
 */
export function ensureCliInPathAuto(opts: CliInstallOptions = {}): DesktopCliInstallStatus {
  const { systemBinDir, userBinDir } = resolveDirs(opts);
  const binary = stableCliBinary(opts.binaryPath, opts.env);
  if (!binary) return getCliInstallStatus(opts);

  // 1. User-writable `~/.local/bin`
  atomicSymlink(join(userBinDir, "helm"), binary, true);
  // Only link `~/.local/bin/helmd` if absent or already a Helm symlink (never clobber standalone `~/.local/bin/helmd`).
  const userHelmdState = inspectCliLink(join(userBinDir, "helmd"), binary);
  if (userHelmdState === "missing" || userHelmdState === "helm") {
    atomicSymlink(join(userBinDir, "helmd"), binary, true);
  }

  // 2. System `/usr/local/bin` (if already present and user-writable)
  if (isWritableDir(systemBinDir)) {
    atomicSymlink(join(systemBinDir, "helm"), binary, false);
    const sysHelmdState = inspectCliLink(join(systemBinDir, "helmd"), binary);
    if (sysHelmdState === "missing" || sysHelmdState === "helm") {
      atomicSymlink(join(systemBinDir, "helmd"), binary, false);
    }
  }

  return getCliInstallStatus(opts);
}

/**
 * Interactive install, from Settings → General → Set up the helm command.
 */
export async function installCliInPath(opts: CliInstallOptions = {}): Promise<DesktopCliInstallStatus> {
  const binary = stableCliBinary(opts.binaryPath, opts.env);
  if (!binary) return getCliInstallStatus(opts);
  return ensureCliInPathAuto(opts);
}
