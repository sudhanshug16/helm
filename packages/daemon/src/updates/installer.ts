import { execFile, spawn, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync, readFileSync, realpathSync, readdirSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readlink, rename, rm, stat, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { resolveHomeDir } from "../util/home-dir";
import { basename, dirname, join } from "node:path";
import { finished } from "node:stream/promises";
import { promisify } from "node:util";
import type { UpdatePhase } from "@helm/protocol";
import { checkMacApp } from "@helm/protocol/mac-app-node";
import { withUpdateLock } from "@helm/protocol/update-lock-node";
import { desktopAsset, platformKey, type DesktopKind, type Release, type ReleaseAsset, type ReleaseClient } from "./release-client";
import { compareSemver, isNewerVersion } from "./semver";
import { parseSemver } from "@helm/protocol";

type Progress = (phase: UpdatePhase, detail: string, progressPercent?: number) => void;
type Run = (command: string, args: string[]) => Promise<string>;
type Detached = (command: string, args: string[], options?: SpawnOptions) => Promise<void>;

export interface DesktopInstallation {
  path: string;
  version?: string;
  kind: Exclude<DesktopKind, "windows">;
}

export interface InstallerHooks {
  platform?: string;
  arch?: string;
  home?: string;
  execPath?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  run?: Run;
  detached?: Detached;
  /** helmd is about to be stopped, by itself or by the system, and comes back right away. */
  restarting?: () => void;
  shutdown?: () => Promise<void>;
  exit?: () => void;
}

const MAC_APP = "/Applications/Helm.app";

/**
 * The enclosing macOS `.app` bundle when `execPath` lives inside one. Files under a signed
 * bundle's `Contents/` are sealed: rewriting any of them makes Gatekeeper reject the whole app.
 */
export function bundledMacAppPath(execPath: string, os: string = process.platform): string | undefined {
  if (os !== "darwin") return undefined;
  return /^(.+?\.app)\/Contents\//i.exec(execPath)?.[1];
}
const exec = promisify(execFile);
const run: Run = async (command, args) => (await exec(command, args, { timeout: 120_000, maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
const detached: Detached = (command, args, options) => new Promise((resolve, reject) => {
  const child = spawn(command, args, { ...options, detached: true, stdio: "ignore" });
  child.once("error", reject);
  child.once("spawn", () => {
    child.unref();
    resolve();
  });
});
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Ensure a sibling `helm -> helmd` symlink exists beside a standalone Unix `helmd` binary.
 * Never overwrites a foreign `helm` binary (e.g. Kubernetes Helm) and never throws on error.
 */
export async function ensureSiblingHelmSymlink(helmdPath: string, os: string = process.platform): Promise<boolean> {
  if (os === "win32" || basename(helmdPath) !== "helmd") return false;
  const dir = dirname(helmdPath);
  const linkPath = join(dir, "helm");
  try {
    const info = await lstat(linkPath);
    if (!info.isSymbolicLink()) return false;
    const raw = await readlink(linkPath);
    if (raw === "helmd" || raw === helmdPath) return true;
    if (basename(raw) !== "helmd") return false;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return false;
  }
  const tmp = join(dir, `.helm-link-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
  try {
    await symlink("helmd", tmp);
    await rename(tmp, linkPath);
    return true;
  } catch {
    await unlink(tmp).catch(() => {});
    return false;
  }
}

export class UpdateInstaller {
  private readonly os: string;
  /** Which releases this helmd can install. Empty in a Cloud Pod: there the host's new image brings a new helmd. */
  readonly platform: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly home: string;
  private readonly run: Run;
  private readonly detached: Detached;

  constructor(private readonly releases: ReleaseClient, private readonly hooks: InstallerHooks = {}) {
    this.os = hooks.platform ?? process.platform;
    this.env = hooks.env ?? process.env;
    this.platform = this.env.HELM_SELF_UPDATE === "0" ? "" : platformKey(this.os, hooks.arch);
    this.home = hooks.home ?? resolveHomeDir(this.env);
    this.run = hooks.run ?? run;
    this.detached = hooks.detached ?? detached;
  }

  async desktop(): Promise<DesktopInstallation | undefined> {
    if (this.os === "darwin" && existsSync(join(MAC_APP, "Contents/Info.plist"))) {
      const version = await this.run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", join(MAC_APP, "Contents/Info.plist")]).catch(() => undefined);
      return { path: MAC_APP, version, kind: "app" };
    }
    if (this.os === "linux") {
      const path = join(this.home, ".local/bin/Helm.AppImage");
      if (existsSync(path)) {
        return { path, version: readOptional(join(this.home, ".helm/desktop-version")), kind: "appimage" };
      }
      // The desktop entry distinguishes the Helm release package from the Kubernetes CLI.
      if (existsSync("/usr/share/applications/Helm.desktop")) {
        const installed = await this.run("dpkg-query", ["-W", "-f=${db:Status-Status}\t${Version}", "helm"]).catch(() => "");
        const [status, version] = installed.split("\t");
        if (status === "installed" && version) return { path: "/usr/share/applications/Helm.desktop", version, kind: "deb" };
      }
    }
  }

  desktopAsset(release: Release, desktop: DesktopInstallation): ReleaseAsset | undefined {
    return desktopAsset(release, this.platform, desktop.kind);
  }

  /** The macOS `.app` bundle that ships this helmd, if any; its files must only change via a Desktop update. */
  bundledDesktopApp(): string | undefined {
    const execPath = this.hooks.execPath ?? process.execPath;
    let real: string | undefined;
    try { real = existsSync(execPath) ? realpathSync(execPath) : undefined; } catch { real = undefined; }
    return bundledMacAppPath(execPath, this.os) ?? (real ? bundledMacAppPath(real, this.os) : undefined);
  }

  daemonTarget(): string {
    const execPath = this.hooks.execPath ?? process.execPath;
    const isBun = (path: string) => /^bun(?:\.exe)?$/i.test(basename(path));
    if (!isBun(execPath) && !isBun(realpathSync(execPath))) return realpathSync(execPath);
    const path = join(this.home, ".local/bin", this.os === "win32" ? "helmd.exe" : "helmd");
    if (existsSync(path) && !isBun(realpathSync(path)) && realpathSync(path) !== realpathSync(execPath)) return realpathSync(path);
    throw new Error("Running helmd from source; install a compiled binary to self-update");
  }

  /** Install the binary and return its restart action so final status can be published first. */
  async installDaemon(
    release: Release, asset: ReleaseAsset, sums: ReadonlyMap<string, string>, progress: Progress,
    options: { relaunch?: boolean } = {},
  ): Promise<() => Promise<void>> {
    const target = this.daemonTarget();
    const appBundle = bundledMacAppPath(target, this.os);
    if (appBundle) {
      // Never write inside a signed bundle; the signed helmd arrives with the Desktop update.
      const installed = await this.run("/usr/libexec/PlistBuddy", [
        "-c", "Print :CFBundleShortVersionString", join(appBundle, "Contents/Info.plist"),
      ]).catch(() => "");
      if (parseSemver(installed) && compareSemver(installed, release.version) >= 0) {
        progress("installing", `Using helmd bundled with Helm ${release.tag}`);
        return () => this.restartDaemon(target);
      }
      throw new Error(`helmd is bundled inside ${basename(appBundle)}; update Helm Desktop so macOS code signing stays intact.`);
    }
    let deferred = false;
    const stage = await mkdtemp(join(dirname(target), ".helmd-update-"));
    try {
      return await withUpdateLock(target, { platform: this.os, run: this.run, busyMessage: "Another update is already in progress." }, async () => {
        const download = join(stage, asset.name);
        await this.download(release, asset, sums, download, progress);
        const binary = join(stage, this.os === "win32" ? "helmd.exe" : "helmd");
        progress("installing", `Installing helmd ${release.tag}`);
        if (/\.(?:zip|tar\.gz)$/.test(asset.name)) {
          await extractBinary(download, basename(binary), binary, this.os, this.env);
        } else {
          await rename(download, binary);
        }
        if (!(await stat(binary)).size) throw new Error("The release contains an empty helmd executable");
        await chmod(binary, 0o755);
        if (this.os === "win32") {
          const head = readFileSync(binary).subarray(0, 2);
          if (head.length < 2 || head[0] !== 0x4d || head[1] !== 0x5a) {
            throw new Error("The release does not contain a valid Windows executable");
          }
          await this.verifyWindowsAuthenticode(target, binary);
          const binaryHash = createHash("sha256").update(readFileSync(binary)).digest("hex");
          deferred = true;
          const relaunch = options.relaunch !== false;
          return async () => {
            try { await this.restartWindows(target, binary, binaryHash, stage, relaunch); }
            catch (error) { await rm(stage, { recursive: true, force: true }); throw error; }
          };
        }
        await rename(binary, target);
        await ensureSiblingHelmSymlink(target, this.os);
        return () => this.restartDaemon(target);
      });
    } finally {
      if (!deferred) await rm(stage, { recursive: true, force: true });
    }
  }

  async installDesktop(
    release: Release, asset: ReleaseAsset, sums: ReadonlyMap<string, string>,
    desktop: DesktopInstallation, progress: Progress,
    options: { force?: boolean } = {},
  ): Promise<void> {
    const stage = await mkdtemp(join(tmpdir(), "helm-desktop-download-"));
    try {
      const download = join(stage, asset.name);
      await this.download(release, asset, sums, download, progress);
      progress("installing", `Installing Helm Desktop ${release.tag}`);
      if (desktop.kind === "app") {
        await this.installMacApp(release, desktop.path, stage, download, !!options.force);
      } else if (desktop.kind === "appimage") {
        await this.installAppImage(release, desktop.path, download, !!options.force);
      } else {
        throw new Error("Use apt to update the installed Helm Desktop package");
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  private download(release: Release, asset: ReleaseAsset, sums: ReadonlyMap<string, string>, path: string, progress: Progress) {
    return this.releases.downloadVerified(release, asset, sums, path,
      (percent) => progress("downloading", `Downloading ${asset.name}`, percent),
      () => progress("verifying", `Verifying ${asset.name}`));
  }

  private async installMacApp(release: Release, target: string, stage: string, download: string, force = false): Promise<void> {
    const mount = join(stage, "mount");
    await mkdir(mount);
    await this.run("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, download]);
    let pids: number[] = [];
    try {
      await withUpdateLock(target, { platform: this.os, run: this.run }, async (lock) => {
        const installedVersion = existsSync(join(target, "Contents/Info.plist"))
          ? await this.run("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", join(target, "Contents/Info.plist")]).catch(() => undefined)
          : undefined;
        if (!force && installedVersion && !isNewerVersion(release.version, installedVersion)) return;
        const app = join(lock, "Helm.app");
        await this.run("/usr/bin/ditto", [join(mount, "Helm.app"), app]);
        await checkMacApp(this.run, { installed: target, next: app, version: release.version });
        // Only drop quarantine: clearing every xattr can strip data a signed bundle depends on.
        await this.run("/usr/bin/xattr", ["-dr", "com.apple.quarantine", app]).catch(() => "");
        const pattern = `^${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/Contents/MacOS/`;
        pids = (await this.run("/usr/bin/pgrep", ["-f", pattern]).catch(() => ""))
          .split(/\s+/).map(Number).filter((pid) => pid > 0);
        // Darwin's RENAME_SWAP publishes the entire bundle in a single filesystem operation.
        const { dlopen, FFIType } = await import("bun:ffi");
        const lib = dlopen("/usr/lib/libSystem.B.dylib", {
          renamex_np: { args: [FFIType.cstring, FFIType.cstring, FFIType.u32], returns: FFIType.int },
        });
        try {
          // Buffers keep compatibility with Bun versions that require a pointer for cstring arguments.
          if (lib.symbols.renamex_np(Buffer.from(app + "\0"), Buffer.from(target + "\0"), 0x00000002) !== 0) {
            throw new Error(`Could not replace ${target}. Check application permissions.`);
          }
        } finally { lib.close(); }
      });
    } finally {
      await this.run("/usr/bin/hdiutil", ["detach", mount]).catch(() => this.run("/usr/bin/hdiutil", ["detach", "-force", mount]));
    }
    if (pids.length) {
      stopDesktop(pids);
      await this.detached("/usr/bin/open", ["-n", "-a", target]);
    }
  }

  private async installAppImage(release: Release, target: string, download: string, force = false): Promise<void> {
    let pids: number[] = [];
    await withUpdateLock(target, { platform: this.os, run: this.run }, async (lock) => {
      const installed = await this.desktop();
      if (!force && installed?.version && !isNewerVersion(release.version, installed.version)) return;
      const staged = join(lock, "Helm.AppImage");
      await Bun.write(staged, Bun.file(download), { mode: 0o755 });
      await chmod(staged, 0o755);
      const marker = join(this.home, ".helm/desktop-version");
      await mkdir(dirname(marker), { recursive: true, mode: 0o700 });
      const markerStage = await mkdtemp(join(dirname(marker), ".desktop-version-"));
      try {
        const version = join(markerStage, "version");
        await writeFile(version, `${release.version}\n`, { mode: 0o600 });
        pids = appImageProcesses(target);
        await rename(staged, target);
        await rename(version, marker);
      } finally {
        await rm(markerStage, { recursive: true, force: true });
      }
    });
    if (pids.length) {
      stopDesktop(pids);
      await this.detached(target, [], { env: appImageEnvironment(this.env) });
    }
  }

  private async restartDaemon(target: string): Promise<void> {
    this.hooks.restarting?.();
    if (this.os === "linux" && (this.env.INVOCATION_ID ||
        await this.run("systemctl", ["--user", "is-active", "helmd.service"]).catch(() => "") === "active")) {
      await this.detached("sh", ["-c", "sleep 0.4 && systemctl --user restart helmd.service"], { env: this.env });
      return;
    }
    if (this.os === "darwin") {
      const job = this.launchJob();
      if (job && await this.run("launchctl", ["print", job]).catch(() => "")) {
        await this.detached("sh", ["-c", 'sleep 0.4 && launchctl kickstart -k "$1"', "helm-update", job], { env: this.env });
        return;
      }
    }
    await delay(400);
    await this.hooks.shutdown?.();
    await this.detached(target, this.hooks.args ?? process.argv.slice(2), { env: this.env });
    (this.hooks.exit ?? (() => process.exit(0)))();
  }

  private launchJob(): string | undefined {
    const name = this.env.LAUNCH_JOB_NAME ?? (existsSync(join(this.home, "Library/LaunchAgents/com.helm.helmd.plist")) ? "com.helm.helmd" : undefined);
    return name && `gui/${process.getuid?.()}/${name}`;
  }

  private windowsPowerShell(): string {
    const sysRoot = this.env.SystemRoot || this.env.WINDIR || "C:\\Windows";
    return `${sysRoot.replace(/[\\/]+$/, "")}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
  }

  /**
   * Enforces Authenticode signing continuity on Windows: once the installed `helmd.exe` is signed,
   * an unsigned, invalidly-signed, or differently-signed binary must never replace it.
   */
  private async verifyWindowsAuthenticode(target: string, nextBinary: string): Promise<void> {
    const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `$c = Get-AuthenticodeSignature -LiteralPath ${quote(target)}`,
      `$n = Get-AuthenticodeSignature -LiteralPath ${quote(nextBinary)}`,
      "@{ curSigned = ($null -ne $c.SignerCertificate); curStatus = [string]$c.Status; curSubject = [string]($c.SignerCertificate.Subject); nextSigned = ($null -ne $n.SignerCertificate); nextStatus = [string]$n.Status; nextSubject = [string]($n.SignerCertificate.Subject) } | ConvertTo-Json -Compress",
    ].join("\n");
    const raw = await this.run(this.windowsPowerShell(), [
      "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
    ]);
    let info: { curSigned?: boolean; curSubject?: string; nextSigned?: boolean; nextStatus?: string; nextSubject?: string };
    try {
      info = JSON.parse(raw) as typeof info;
    } catch {
      throw new Error("Could not verify Windows Authenticode signature for helmd update");
    }
    if (info.curSigned) {
      if (!info.nextSigned) throw new Error("The update is unsigned and cannot replace a signed helmd.");
      if (info.nextStatus !== "Valid") throw new Error(`The update's Authenticode signature is not valid (${info.nextStatus ?? "unknown"}).`);
      if (!info.curSubject || !info.nextSubject || info.curSubject.toLowerCase() !== info.nextSubject.toLowerCase()) {
        throw new Error("The update was signed by a different publisher than the installed helmd.");
      }
    } else if (info.nextSigned && info.nextStatus !== "Valid") {
      throw new Error(`The update has an invalid Authenticode signature (${info.nextStatus ?? "unknown"}).`);
    }
  }

  private async restartWindows(target: string, binary: string, expectedSha256: string, stage: string, relaunch = true): Promise<void> {
    this.hooks.restarting?.();
    const quote = (s: string) => `'${s.replaceAll("'", "''")}'`;
    const args = (this.hooks.args ?? process.argv.slice(2)).map(windowsArgument).join(" ");
    const previous = join(stage, "previous.exe");
    const start = relaunch ? `Start-Process -FilePath ${quote(target)}${args ? ` -ArgumentList ${quote(args)}` : ""}` : undefined;
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `Wait-Process -Id ${process.pid} -Timeout 45 -ErrorAction SilentlyContinue`,
      `if (Get-Process -Id ${process.pid} -ErrorAction SilentlyContinue) { exit 1 }`,
      "try {",
      // Re-verify SHA-256 right before swapping to eliminate TOCTOU between check and use.
      `  $actual = (Get-FileHash -LiteralPath ${quote(binary)} -Algorithm SHA256).Hash.ToLowerInvariant()`,
      `  if ($actual -ne ${quote(expectedSha256.toLowerCase())}) { throw 'Staged helmd binary changed before replacement' }`,
      `  [System.IO.File]::Replace(${quote(binary)}, ${quote(target)}, ${quote(previous)})`,
      ...(start ? [`  ${start}`] : []),
      "} catch {",
      `  if (Test-Path -LiteralPath ${quote(previous)}) { [System.IO.File]::Replace(${quote(previous)}, ${quote(target)}, $null) }`,
      ...(start ? [`  ${start}`] : []),
      "  throw",
      "} finally {",
      `  Remove-Item -LiteralPath ${quote(stage)} -Recurse -Force -ErrorAction SilentlyContinue`,
      "}",
    ].join("\n");
    await this.detached(this.windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
      env: this.env, windowsHide: true,
    });
    if (!relaunch) return;
    await delay(400);
    await this.hooks.shutdown?.();
    (this.hooks.exit ?? (() => process.exit(0)))();
  }
}

async function extractBinary(archive: string, member: string, path: string, os: string = process.platform, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const sysRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
  const tarCmd = os === "win32" ? `${sysRoot.replace(/[\\/]+$/, "")}\\System32\\tar.exe` : "tar";
  const child = spawn(tarCmd, ["-xOf", archive, member], {
    stdio: ["ignore", "pipe", "ignore"],
  });
  const exit = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => code === 0 ? resolve() : reject(new Error(`Could not extract ${member} from ${basename(archive)}`)));
  });
  const stream = createWriteStream(path, { flags: "wx", mode: 0o700 });
  child.stdout.pipe(stream);
  try { await Promise.all([exit, finished(stream)]); }
  finally { child.stdout.destroy(); stream.destroy(); }
}

function readOptional(path: string): string | undefined {
  try { return readFileSync(path, "utf8").trim() || undefined; } catch { return undefined; }
}

function appImageProcesses(target: string): number[] {
  const pids = readdirSync("/proc").filter((entry) => /^\d+$/.test(entry));
  return pids.filter((pid) => readOptional(`/proc/${pid}/environ`)?.split("\0").includes(`APPIMAGE=${target}`)).map(Number);
}

function stopDesktop(pids: number[]): void {
  for (const pid of pids) {
    try { process.kill(pid, "SIGTERM"); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }
}

export function appImageEnvironment(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const key of ["APPIMAGE", "APPDIR", "ARGV0", "OWD"]) delete copy[key];
  return copy;
}

function windowsArgument(arg: string): string {
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/\\+$/, "$&$&")}"`;
}
