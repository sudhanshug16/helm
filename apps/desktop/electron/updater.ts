/**
 * Native Helm Desktop self-update: download the release installer, verify it
 * against the release's `SHA256SUMS.txt`, install it in place, and relaunch.
 *
 * Installer names match `desktopAssets` in packages/daemon/src/updates/release-client.ts
 * (`Helm_<version>_aarch64.dmg`, `Helm_<version>_amd64.AppImage`, `Helm_<version>_x64-setup.exe`, …).
 */
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { compareSemver, downloadBytes, isNewerVersion, parseSemver, RELEASE_DOWNLOAD, type DownloadLimits } from "@helm/protocol";
import { withUpdateLock } from "@helm/protocol/update-lock-node";

/** Helm starts again after an update without bringing Ardia to the front. */
export const QUIET_START = "--helm-quiet";

export const SHA256_SUMS = "SHA256SUMS.txt";

export interface UpdateProgress {
  phase: "downloading" | "verifying" | "installing" | "restarting";
  progressPercent?: number;
  detail?: string;
}

export interface ClientInfo { version: string; os: string; arch: string; canSelfUpdate: boolean }

export interface ApplyInput { version: string; assetUrl: string; sha256SumsUrl: string; assetName: string }

export interface UpdaterHost {
  version: string;
  isPackaged: boolean;
  execPath: string;
  emit(progress: UpdateProgress): void;
  exit(): void;
  /** Keep the app from quitting until the returned function is called. Throws when it is already quitting. */
  holdQuit(): () => void;
  /** Waits until the app may be replaced and restarted. */
  beforeInstall(): Promise<void>;
}

/**
 * Postpones quitting while an update is being installed: exiting then would leave the update lock and a mounted disk
 * image behind. A quit asked for meanwhile happens on release, unless the update already restarts the app.
 */
export function createQuitHold(app: { quitting(): boolean; quit(): void }) {
  let held = false;
  let requested = false;
  return {
    hold(): () => void {
      if (app.quitting()) throw new Error("Helm is quitting; the update was not installed.");
      held = true;
      return () => {
        if (!held) return;
        held = false;
        const quit = requested && !app.quitting();
        requested = false;
        if (quit) app.quit();
      };
    },
    /** For `before-quit`: true when the quit has to wait. */
    postpone(): boolean {
      if (held) requested = true;
      return held;
    },
  };
}

/** What `spawnSync` reports, without blocking the main process. `status` is null when a signal ended the child. */
export interface ChildResult { status: number | null; stdout: string; stderr: string; error?: Error }
export type RunChild = (program: string, args: string[], options?: { env?: NodeJS.ProcessEnv; timeout?: number }) => Promise<ChildResult>;

/** Never rejects: a child that cannot start or times out is reported in `error`. */
export const runChild: RunChild = (program, args, options = {}) => new Promise((resolve) => {
  try {
    const child = execFile(program, args, { ...options, encoding: "utf8", maxBuffer: Infinity }, (error, stdout, stderr) => {
      process.off("exit", stop);
      const status = !error ? 0 : typeof error.code === "number" ? error.code : null;
      resolve({ status, stdout, stderr, ...(error && (error.killed || typeof error.code === "string") && { error }) });
    });
    const stop = () => { child.kill(); };
    process.once("exit", stop);
    child.stdin?.end(); // Like `spawnSync`: a child that asks a question gets end-of-file, not an endless wait.
  } catch (error) {
    resolve({ status: null, stdout: "", stderr: "", error: error as Error });
  }
});

/** Replaced in tests. */
export interface UpdaterDeps {
  platform: NodeJS.Platform;
  arch: NodeJS.Architecture;
  installation: (host: UpdaterHost) => string | undefined;
  child: RunChild;
  relaunch: (program: string, args: string[]) => void;
  limits: DownloadLimits;
}

const SUFFIXES: Record<string, string[]> = {
  "darwin-arm64": ["aarch64.dmg"],
  "darwin-x64": ["x64.dmg"],
  "linux-x64": ["amd64.AppImage"],
  "linux-arm64": ["aarch64.AppImage"],
  "win32-x64": ["x64-setup.exe"],
};

export function assetNames(version: string, platform = process.platform, arch = process.arch): string[] {
  return (SUFFIXES[`${platform}-${arch}`] ?? []).map((suffix) => `Helm_${version}_${suffix}`);
}

/** Where this installation lives, when it can replace itself. */
export function installation(host: Pick<UpdaterHost, "isPackaged" | "execPath">, env: NodeJS.ProcessEnv = process.env, platform = process.platform): string | undefined {
  if (!host.isPackaged || !assetNames("", platform).length) return undefined;
  if (platform === "darwin") {
    const app = "/Applications/Helm.app";
    return host.execPath.startsWith(`${app}/`) ? app : undefined;
  }
  if (platform === "linux") {
    const path = env.APPIMAGE;
    if (!path || !isAbsolute(path) || !path.endsWith(".AppImage")) return undefined;
    try { return statSync(path).isFile() ? realpathSync(path) : undefined; } catch { return undefined; }
  }
  if (platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LOCALAPPDATA].filter((value): value is string => !!value);
    const exe = host.execPath.toLowerCase();
    return roots.some((root) => exe.startsWith(root.toLowerCase())) ? host.execPath : undefined;
  }
  return undefined;
}

export function getClientInfo(host: Pick<UpdaterHost, "version" | "isPackaged" | "execPath">): ClientInfo {
  return { version: host.version, os: process.platform, arch: process.arch, canSelfUpdate: !!installation(host) };
}

/** `https://github.com/<owner>/<repo>/releases/download/v<version>/<asset>` → `[owner, repo]` (lowercased). */
export function githubReleasePath(raw: string, asset: string, version: string): [string, string] {
  const fail = () => new Error("Expected an HTTPS GitHub release download URL.");
  let url: URL;
  try { url = new URL(raw); } catch { throw fail(); }
  const parts = url.pathname.split("/").slice(1);
  const decode = (value: string) => value.replace(/%2b/gi, "+");
  if (url.protocol !== "https:" || url.hostname !== "github.com" || url.port || url.username || url.password || url.search || url.hash
    || parts.length !== 6 || parts[2] !== "releases" || parts[3] !== "download"
    || decode(parts[4]!) !== `v${version}` || decode(parts[5]!) !== asset
    || !/^[A-Za-z0-9-]+$/.test(parts[0]!) || !/^[A-Za-z0-9_.-]+$/.test(parts[1]!)) throw fail();
  return [parts[0]!.toLowerCase(), parts[1]!.toLowerCase()];
}

/** The single SHA-256 for `asset` in a `SHA256SUMS.txt` body. */
export function checksumFor(sums: string, asset: string): string {
  const hashes = sums.split(/\r?\n/).flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    if (fields.length !== 2) return [];
    const [hash, file] = fields as [string, string];
    return file.replace(/^\*/, "") === asset && /^[a-f0-9]{64}$/i.test(hash) ? [hash.toLowerCase()] : [];
  });
  if (!hashes.length) throw new Error(`Missing SHA-256 checksum for ${asset}.`);
  if (hashes.length > 1) throw new Error(`Duplicate SHA-256 checksum for ${asset}.`);
  return hashes[0]!;
}

export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  await pipeline(createReadStream(path), hash);
  return hash.digest("hex");
}

async function download(url: string, path: string, limits: DownloadLimits, onPercent?: (percent?: number) => void): Promise<void> {
  let total: number | undefined;
  let received = 0;
  let last = -1;
  const body = Readable.from(downloadBytes(async (headers, signal) => {
    const response = await fetch(url, { redirect: "follow", headers, signal });
    if (!response.url.startsWith("https://")) throw new Error("Release downloads must stay on HTTPS.");
    if (!response.ok || !response.body) throw new Error(`Download failed: HTTP ${response.status}`);
    return response;
  }, limits, (size) => { total = size; }));
  body.on("data", (chunk: Uint8Array) => {
    received += chunk.length;
    if (!total || !onPercent) return;
    const percent = Math.min(100, Math.floor((received / total) * 100));
    if (percent !== last) { last = percent; onPercent(percent); }
  });
  await pipeline(body, createWriteStream(path, { mode: 0o600 }));
}

/** Fallback for private releases: the GitHub CLI can use credentials already on this machine. */
async function ghDownload(child: RunChild, release: [string, string], version: string, path: string): Promise<void> {
  const env: NodeJS.ProcessEnv = { ...process.env, GH_PROMPT_DISABLED: "1", ...(process.env.HELM_GITHUB_TOKEN && { GH_TOKEN: process.env.HELM_GITHUB_TOKEN }) };
  const result = await child("gh", ["release", "download", `v${version}`, "--repo", `github.com/${release[0]}/${release[1]}`, "--pattern", basename(path), "--dir", dirname(path)], { env, timeout: 600_000 });
  if (result.status !== 0) throw new Error("gh release download failed");
}

async function fetchAsset(child: RunChild, url: string, path: string, release: [string, string], version: string, limits: DownloadLimits, onPercent?: (percent?: number) => void) {
  try {
    await download(url, path, limits, onPercent);
  } catch (error) {
    rmSync(path, { force: true });
    onPercent?.(undefined);
    try { await ghDownload(child, release, version, path); } catch { throw error; }
  }
}

async function run(child: RunChild, program: string, args: string[], timeout?: number): Promise<string> {
  const result = await child(program, args, { timeout });
  if (result.error) throw new Error(`${program}: ${result.error.message}`);
  if (result.status !== 0) throw new Error(`${program} failed: ${result.stderr.trim()}`);
  return result.stdout;
}

/** Exclusive per-installation lock directory (`.<name>.helm-update` beside the target), shared with helmd. */
function withLock<T>(target: string, deps: UpdaterDeps, fn: (dir: string) => Promise<T> | T): Promise<T> {
  return withUpdateLock(target, {
    platform: deps.platform,
    run: (program, args) => run(deps.child, program, args, 30_000),
    // Not the async `rm`: Electron patches the calls it is built on and treats the `app.asar` in a bundle as a directory.
    remove: (path) => rmSync(path, { recursive: true, force: true }),
    busyMessage: "Another process is updating this Helm Desktop installation.",
  }, fn);
}

/** Detached relaunch once this process exits (up to a minute: it may still save a clip and stop helmd); strips AppImage runtime variables. */
function relaunch(program: string, args: string[]): void {
  const env = { ...process.env };
  const appDir = env.APPDIR;
  if (appDir) {
    for (const key of ["LD_LIBRARY_PATH", "XDG_DATA_DIRS"]) {
      const value = env[key];
      if (value) env[key] = value.split(":").filter((path) => !path.startsWith(appDir)).join(":");
    }
  }
  for (const key of ["APPIMAGE", "APPDIR", "ARGV0", "OWD"]) delete env[key];
  // Wait for this process (and its helmd sidecar shutdown) instead of a blind sleep.
  const script = 'i=0; while kill -0 "$HELM_UPDATE_PID" 2>/dev/null && [ "$i" -lt 600 ]; do sleep 0.1; i=$((i+1)); done; exec "$@"';
  spawn("/bin/sh", ["-c", script, "helm-update", program, ...args], {
    env: { ...env, HELM_UPDATE_PID: String(process.pid) }, detached: true, stdio: "ignore",
  }).unref();
}

async function installLinux(target: string, asset: string, version: string, installedAtLeast: (v: string) => boolean, deps: UpdaterDeps): Promise<void> {
  const home = process.env.HOME;
  const marker = home && target === join(home, ".local/bin/Helm.AppImage") ? join(home, ".helm/desktop-version") : undefined;
  await withLock(target, deps, (lock) => {
    let current: string | undefined;
    try { current = marker ? readFileSync(marker, "utf8").trim() : undefined; } catch { current = undefined; }
    if (current && installedAtLeast(current)) return;
    const staged = join(lock, "Helm.AppImage");
    copyFileSync(asset, staged);
    chmodSync(staged, 0o755);
    renameSync(staged, target);
    if (marker) {
      mkdirSync(dirname(marker), { recursive: true });
      const tmp = `${marker}.${process.pid}.tmp`;
      writeFileSync(tmp, `${version}\n`);
      renameSync(tmp, marker);
    }
  });
  deps.relaunch(target, []);
}

declare const verified: unique symbol;
/** Path of a bundle that passed `verifyMacSignature`. Only that function makes one, so a missing `await` cannot compile. */
export type VerifiedApp = string & { readonly [verified]: true };

/** Refuse to publish a bundle whose signature is invalid or was modified (ad-hoc signatures pass). */
export async function verifyMacSignature(app: string, child: RunChild = runChild): Promise<VerifiedApp> {
  const signed = await child("/usr/bin/codesign", ["-dv", app]);
  if (signed.error) throw new Error(`codesign: ${signed.error.message}`);
  if (signed.status === null) throw new Error("codesign: ended before it finished");
  // Unsigned local builds have nothing to verify; anything signed must verify strictly.
  if (signed.status !== 0 && /not signed at all/i.test(signed.stderr)) return app as VerifiedApp;
  const result = await child("/usr/bin/codesign", ["--verify", "--deep", "--strict", app]);
  if (result.error || result.status !== 0) {
    const detail = result.stderr.trim() || result.error?.message || `exit ${result.status}`;
    throw new Error(`The downloaded Helm.app failed code signature verification: ${detail}`);
  }
  return app as VerifiedApp;
}

/** Synchronous on purpose: nothing may run between the two renames. */
export function swapMacApp(staged: VerifiedApp, target: string, previous: string): void {
  renameSync(target, previous);
  try {
    renameSync(staged, target);
  } catch (error) {
    renameSync(previous, target);
    throw error;
  }
}

async function installMac(target: string, asset: string, stage: string, installedAtLeast: (v: string) => boolean, deps: UpdaterDeps): Promise<void> {
  const { child } = deps;
  const mount = join(stage, "mount");
  mkdirSync(mount);
  await run(child, "/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, asset]);
  let failure: unknown;
  try {
    await withLock(target, deps, async (lock) => {
      const current = (await run(child, "/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", join(target, "Contents/Info.plist")])).trim();
      if (installedAtLeast(current)) return;
      const staged = join(lock, "Helm.app");
      await run(child, "/usr/bin/ditto", [join(mount, "Helm.app"), staged]);
      // Only drop quarantine; non-zero just means there was none. Other xattrs stay intact.
      await child("/usr/bin/xattr", ["-dr", "com.apple.quarantine", staged]);
      swapMacApp(await verifyMacSignature(staged, child), target, join(lock, "Helm.previous.app"));
    });
  } catch (error) {
    failure = error;
  }
  try {
    await run(child, "/usr/bin/hdiutil", ["detach", mount]);
  } catch {
    try { await run(child, "/usr/bin/hdiutil", ["detach", "-force", mount]); } catch { /* best effort */ }
  }
  if (failure) throw failure;
  deps.relaunch("/usr/bin/open", ["-n", "-a", "/Applications/Helm.app", "--args", QUIET_START]);
}

const WINDOWS_SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  Wait-Process -Id ([int]$env:HELM_UPDATE_PID) -Timeout 45 -ErrorAction SilentlyContinue
  if (Get-Process -Id ([int]$env:HELM_UPDATE_PID) -ErrorAction SilentlyContinue) { exit 1 }
  $installer = Start-Process -FilePath $env:HELM_UPDATE_ASSET -ArgumentList '/S' -Wait -PassThru
  if ($installer.ExitCode -notin 0,3010) { throw "Installer returned $($installer.ExitCode)" }
} finally {
  Remove-Item -LiteralPath $env:HELM_UPDATE_STAGE -Recurse -Force -ErrorAction SilentlyContinue
  Start-Process -FilePath $env:HELM_UPDATE_TARGET
}
`;

function installWindows(target: string, asset: string, stage: string): void {
  spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT], {
    env: { ...process.env, HELM_UPDATE_PID: String(process.pid), HELM_UPDATE_TARGET: target, HELM_UPDATE_ASSET: asset, HELM_UPDATE_STAGE: stage },
    detached: true, stdio: "ignore", windowsHide: true,
  }).unref();
}

let updating = false;

const defaultDeps: UpdaterDeps = { platform: process.platform, arch: process.arch, installation: (host) => installation(host), child: runChild, relaunch, limits: RELEASE_DOWNLOAD };

export async function applySelfUpdate(host: UpdaterHost, input: ApplyInput, overrides: Partial<UpdaterDeps> = {}): Promise<void> {
  const deps = { ...defaultDeps, ...overrides };
  const version = input.version.replace(/^v/, "");
  if (!isNewerVersion(version, host.version)) throw new Error("The update must be newer than this Helm Desktop version.");
  if (!assetNames(version, deps.platform, deps.arch).includes(input.assetName)) throw new Error("The release asset does not match this Helm Desktop platform.");
  const release = githubReleasePath(input.assetUrl, input.assetName, version);
  const sumsRelease = githubReleasePath(input.sha256SumsUrl, SHA256_SUMS, version);
  if (release.join("/") !== sumsRelease.join("/")) throw new Error("The asset and checksum file must belong to the same GitHub release.");
  const target = deps.installation(host);
  if (!target) throw new Error("This Helm Desktop installation cannot self-update.");
  if (updating) throw new Error("A Helm Desktop update is already in progress.");
  updating = true;
  const stage = join(tmpdir(), `.helm-desktop-download-${process.pid}-${Date.now()}`);
  let keepStage = false;
  let releaseQuit: (() => void) | undefined;
  try {
    mkdirSync(stage, { mode: 0o700 });
    const sums = join(stage, SHA256_SUMS);
    const asset = join(stage, input.assetName);
    host.emit({ phase: "downloading", detail: "Fetching checksums…" });
    await fetchAsset(deps.child, input.sha256SumsUrl, sums, release, version, { ...deps.limits, maxMs: 30_000 });
    const expected = checksumFor(readFileSync(sums, "utf8"), input.assetName);
    host.emit({ phase: "downloading", progressPercent: 0, detail: `Downloading ${input.assetName}…` });
    await fetchAsset(deps.child, input.assetUrl, asset, release, version, deps.limits, (percent) => host.emit({
      phase: "downloading", ...(percent !== undefined && { progressPercent: percent }),
      detail: percent !== undefined ? `Downloading ${input.assetName} (${percent}%)` : `Downloading ${input.assetName}…`,
    }));
    host.emit({ phase: "verifying", detail: "Verifying SHA-256 checksum…" });
    if ((await sha256File(asset)) !== expected) throw new Error("Helm Desktop asset failed SHA-256 verification.");
    await host.beforeInstall();
    // From before the disk image is attached until the lock is released and the image detached.
    releaseQuit = host.holdQuit();
    host.emit({ phase: "installing", detail: `Installing Helm v${version}…` });
    const installedAtLeast = (installed: string) => !!parseSemver(installed) && compareSemver(installed, version) >= 0;
    if (deps.platform === "linux") await installLinux(target, asset, version, installedAtLeast, deps);
    else if (deps.platform === "darwin") await installMac(target, asset, stage, installedAtLeast, deps);
    else if (deps.platform === "win32") { installWindows(target, asset, stage); keepStage = true; }
    else throw new Error("Desktop updates are unavailable on this platform.");
    host.emit({ phase: "restarting", progressPercent: 100, detail: "Relaunching Helm…" });
    host.exit();
  } catch (error) {
    updating = false;
    throw error;
  } finally {
    try {
      if (!keepStage && existsSync(stage)) rmSync(stage, { recursive: true, force: true });
    } finally {
      releaseQuit?.();
    }
  }
}
