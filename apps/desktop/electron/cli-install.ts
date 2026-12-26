/**
 * Exposes the `helm` CLI binary bundled inside Helm Desktop (`Helm.app` on macOS,
 * packaged `.deb` on Linux) on the user's shell PATH via symlinks — never
 * overwriting a foreign `helm` binary (such as Kubernetes Helm) and never
 * symlinking to an ephemeral AppImage `/tmp/.mount_*` path.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import type { DesktopCliInstallStatus } from "../src/lib/desktop-bridge";

export type CliLinkState = "missing" | "same" | "helm" | "foreign";

export type CliShellRunner = (program: string, args: string[]) => Promise<{ status: number | null; stdout: string; stderr: string; error?: Error }>;

export interface CliInstallOptions {
  /** Bundled `helmd` executable path (e.g. `/Applications/Helm.app/Contents/Resources/bin/helmd`). */
  binaryPath?: string;
  platform?: NodeJS.Platform;
  home?: string;
  systemBinDir?: string;
  userBinDir?: string;
  env?: NodeJS.ProcessEnv;
  run?: CliShellRunner;
}

const defaultRun: CliShellRunner = (program, args) =>
  new Promise((resolveResult) => {
    try {
      execFile(program, args, { encoding: "utf8", timeout: 120_000 }, (error, stdout, stderr) => {
        const status = !error ? 0 : typeof error.code === "number" ? error.code : null;
        resolveResult({ status, stdout, stderr, ...(error ? { error } : {}) });
      });
    } catch (error) {
      resolveResult({ status: null, stdout: "", stderr: "", error: error as Error });
    }
  });

const isEphemeralMount = (filePath: string, env: NodeJS.ProcessEnv): boolean => {
  if (/^\/tmp\/\.mount_/i.test(filePath)) return true;
  const appDir = env.APPDIR?.trim();
  if (appDir && (filePath === appDir || filePath.startsWith(`${appDir.replace(/\/+$/, "")}/`))) return true;
  return false;
};

/**
 * Returns `binaryPath` only when it is a stable executable safe to symlink from a
 * persistent PATH directory (skips Windows and ephemeral Linux AppImage mounts).
 */
export function stableCliBinary(
  binaryPath: string | undefined,
  opts: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): string | undefined {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32" || !binaryPath || !isAbsolute(binaryPath)) return undefined;
  const env = opts.env ?? process.env;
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
  const { platform, systemBinDir, userBinDir } = resolveDirs(opts);
  const env = opts.env ?? process.env;
  if (platform === "win32") {
    return {
      supported: false,
      installed: false,
      linkedPaths: [],
      inSystemPath: false,
      detail: "Automatic PATH symlinking is supported on macOS and Linux.",
    };
  }

  const binary = stableCliBinary(opts.binaryPath, { platform, env });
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
      detail: "Install Helm Desktop in /Applications (macOS) or via the system package to link the helm CLI.",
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
  const { platform, systemBinDir, userBinDir } = resolveDirs(opts);
  const env = opts.env ?? process.env;
  const binary = stableCliBinary(opts.binaryPath, { platform, env });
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

const shQuote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
const appleScriptString = (value: string): string => `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

/**
 * Interactive install triggered by the macOS "Install 'helm' Command in PATH…" menu item
 * or Settings → Pods & Mesh → Local engine. On macOS, requests native Touch ID / admin
 * privileges via `osascript` if `/usr/local/bin` is root-owned (unless a foreign binary occupies it).
 */
export async function installCliInPath(opts: CliInstallOptions = {}): Promise<DesktopCliInstallStatus> {
  const { platform, systemBinDir } = resolveDirs(opts);
  const env = opts.env ?? process.env;
  const binary = stableCliBinary(opts.binaryPath, { platform, env });
  if (!binary) return getCliInstallStatus(opts);

  // First ensure every writable location silently (`~/.local/bin` + writable `/usr/local/bin`).
  const afterAuto = ensureCliInPathAuto(opts);
  if (afterAuto.inSystemPath) return afterAuto;

  const systemHelm = join(systemBinDir, "helm");
  const systemHelmState = inspectCliLink(systemHelm, binary);
  if (systemHelmState === "foreign") {
    return afterAuto;
  }

  // On macOS, elevate via native AppleScript admin dialog to create `/usr/local/bin/helm` (and `helmd` if safe).
  if (platform === "darwin") {
    const commands = [
      `mkdir -p ${shQuote(systemBinDir)}`,
      `ln -sfn ${shQuote(binary)} ${shQuote(systemHelm)}`,
    ];
    const systemHelmd = join(systemBinDir, "helmd");
    const systemHelmdState = inspectCliLink(systemHelmd, binary);
    if (systemHelmdState === "missing" || systemHelmdState === "helm") {
      commands.push(`ln -sfn ${shQuote(binary)} ${shQuote(systemHelmd)}`);
    }
    const shellCmd = commands.join(" && ");
    const runner = opts.run ?? defaultRun;
    const result = await runner("/usr/bin/osascript", [
      "-e",
      `do shell script ${appleScriptString(shellCmd)} with administrator privileges`,
    ]);
    if (result.status !== 0) {
      const msg = (result.stderr || result.error?.message || "Authorization failed").trim();
      const canceled = /user cancel|-128/i.test(msg);
      const current = getCliInstallStatus(opts);
      return {
        ...current,
        detail: canceled
          ? current.installed
            ? `Canceled. Still linked at ${current.installedPath}.`
            : "Canceled."
          : `Could not link ${systemHelm}: ${msg}`,
      };
    }
    return getCliInstallStatus(opts);
  }

  return getCliInstallStatus(opts);
}
