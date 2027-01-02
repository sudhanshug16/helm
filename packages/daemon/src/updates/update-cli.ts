import { parseSemver, UpdateRepo, UpdateVersion, type UpdatePhase } from "@helm/protocol";
import { DEFAULT_PORT, HELMD_VERSION } from "../config";
import { UpdateInstaller, type InstallerHooks } from "./installer";
import { daemonAsset, ReleaseClient } from "./release-client";
import { compareSemver, isNewerVersion } from "./semver";

export const DEFAULT_UPDATE_REPO = "sudhanshug16/helm";

export const UPDATE_USAGE = `helm update — Update the helm / helmd CLI binary from GitHub Releases

Usage:
  helm update [options]

Options:
  --check                Check for a newer release without installing
  --version <tag>        Install a specific release (e.g. v0.1.126 or 0.1.126)
  --force                Reinstall even if already on the target version
  --repo <owner/name>    Override GitHub repository (default: ${DEFAULT_UPDATE_REPO})
  -h, --help             Show this help

Environment:
  HELM_UPDATE_REPO       Default GitHub repository (${DEFAULT_UPDATE_REPO})
  HELM_GITHUB_TOKEN / GITHUB_TOKEN / GH_TOKEN
                         Optional GitHub token (private forks or higher API limits)
`;

export interface LocalDaemonInfo {
  version: string;
  port: number;
}

export interface UpdateCliDeps {
  currentVersion?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  releases?: ReleaseClient;
  installer?: UpdateInstaller;
  installerHooks?: InstallerHooks;
  probeLocalDaemon?: () => Promise<LocalDaemonInfo | null>;
}

interface ParsedUpdateArgs {
  help: boolean;
  check: boolean;
  force: boolean;
  version?: string;
  repo?: string;
}

function parseUpdateArgs(args: string[]): ParsedUpdateArgs {
  const result: ParsedUpdateArgs = { help: false, check: false, force: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else if (arg === "--check") {
      result.check = true;
    } else if (arg === "--force") {
      result.force = true;
    } else if (arg === "--version") {
      const next = args[++i];
      if (!next || next.startsWith("-")) throw new Error("Missing value for --version");
      result.version = next.trim();
    } else if (arg.startsWith("--version=")) {
      const val = arg.slice("--version=".length).trim();
      if (!val) throw new Error("Missing value for --version");
      result.version = val;
    } else if (arg === "--repo") {
      const next = args[++i];
      if (!next || next.startsWith("-")) throw new Error("Missing value for --repo");
      result.repo = next.trim();
    } else if (arg.startsWith("--repo=")) {
      const val = arg.slice("--repo=".length).trim();
      if (!val) throw new Error("Missing value for --repo");
      result.repo = val;
    } else {
      throw new Error(`Unknown option '${arg}'. Run 'helm update --help' for usage.`);
    }
  }
  return result;
}

async function defaultProbeLocalDaemon(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
): Promise<LocalDaemonInfo | null> {
  const rawPort = env.HELM_PORT ? Number(env.HELM_PORT) : DEFAULT_PORT;
  const port = Number.isInteger(rawPort) && rawPort > 0 && rawPort < 65536 ? rawPort : DEFAULT_PORT;
  try {
    const res = await fetchImpl(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(500),
    });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => undefined)) as { service?: string; version?: string } | undefined;
    if (body?.service !== "helmd" || typeof body.version !== "string" || !body.version) return null;
    return { version: body.version, port };
  } catch {
    return null;
  }
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM" || code === "EROFS") return true;
  const msg = error instanceof Error ? error.message : String(error);
  return /\b(?:EACCES|EPERM|permission denied)\b/i.test(msg);
}

export async function runUpdateCli(args: string[], deps: UpdateCliDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((line: string) => console.log(line));
  const errOut = deps.stderr ?? ((line: string) => console.error(line));
  const env = deps.env ?? process.env;
  const currentVersion = (deps.currentVersion ?? HELMD_VERSION).replace(/^v/, "");

  let parsed: ParsedUpdateArgs;
  try {
    parsed = parseUpdateArgs(args);
  } catch (error) {
    errOut(`helm update: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  if (parsed.help) {
    out(UPDATE_USAGE);
    return 0;
  }

  let repo: string;
  let targetVersion: string | undefined;
  try {
    repo = UpdateRepo.parse(parsed.repo || env.HELM_UPDATE_REPO?.trim() || DEFAULT_UPDATE_REPO);
    if (parsed.version) {
      targetVersion = UpdateVersion.parse(parsed.version);
    }
  } catch (error) {
    errOut(`helm update: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }

  const token = (env.HELM_GITHUB_TOKEN || env.GITHUB_TOKEN || env.GH_TOKEN)?.trim() || undefined;
  const fetchImpl = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const releases = deps.releases ?? new ReleaseClient(currentVersion, { fetch: fetchImpl, token });
  const installer = deps.installer ?? new UpdateInstaller(releases, { env, ...deps.installerHooks });

  try {
    out(targetVersion ? `Checking ${repo} for ${targetVersion}...` : `Checking ${repo} for updates...`);
    const release = await releases.release(repo, targetVersion);

    const hasSemver = !!parseSemver(currentVersion) && !!parseSemver(release.version);
    const newer = hasSemver ? isNewerVersion(release.version, currentVersion) : release.version !== currentVersion;
    const same = hasSemver ? compareSemver(release.version, currentVersion) === 0 : release.version === currentVersion;

    if (parsed.check) {
      if (newer) {
        out(`Update available: v${currentVersion} -> ${release.tag}`);
        out(`  Release: ${release.url}`);
        out("  Run 'helm update' to install.");
      } else if (same) {
        out(`helm v${currentVersion} is up to date (${release.tag}).`);
      } else {
        out(`helm v${currentVersion} is ahead of latest release ${release.tag}.`);
      }
      return 0;
    }

    if (!targetVersion && !parsed.force && !newer) {
      out(`helm v${currentVersion} is already up to date (${release.tag}).`);
      return 0;
    }
    if (targetVersion && same && !parsed.force) {
      out(`helm is already at ${release.tag}. Pass --force to reinstall.`);
      return 0;
    }

    let lastPhaseKey = "";
    const progress = (phase: UpdatePhase, detail: string) => {
      const key = `${phase}:${detail}`;
      if (key === lastPhaseKey) return;
      lastPhaseKey = key;
      out(`  ${detail}...`);
    };

    const bundledApp = installer.bundledDesktopApp();
    if (bundledApp) {
      const desktop = await installer.desktop();
      if (!desktop || desktop.path !== bundledApp) {
        errOut(
          `helm update: helm is bundled inside ${bundledApp}. Update it from Helm's Settings -> Updates in Ardia, or re-run scripts/install.sh so macOS code signing stays intact.`,
        );
        return 1;
      }
      const desktopAsset = installer.desktopAsset(release, desktop);
      if (!desktopAsset) {
        errOut(`helm update: no matching Helm Desktop installer found for ${installer.platform} in ${release.tag}.`);
        return 1;
      }
      out(`helm is bundled inside ${bundledApp}; updating Helm Desktop to ${release.tag} so macOS code signing stays intact.`);
      const sums = await releases.checksums(release);
      await installer.installDesktop(release, desktopAsset, sums, desktop, progress, {
        force: parsed.force || !!targetVersion,
      });
      out(`Updated Helm Desktop (and bundled helm CLI) v${currentVersion} -> ${release.tag} (${desktop.path}).`);
      const running = deps.probeLocalDaemon
        ? await deps.probeLocalDaemon()
        : await defaultProbeLocalDaemon(env, fetchImpl);
      if (running && running.version !== release.version) {
        out(
          `Note: local helmd v${running.version} is still running on 127.0.0.1:${running.port} — restart it to pick up ${release.tag}.`,
        );
      }
      return 0;
    }

    let target: string;
    try {
      target = installer.daemonTarget();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("Running helmd from source")) {
        errOut(
          "helm update: running from a source checkout. Run 'git pull && bun install', or install a release binary via scripts/install.sh --cli-only.",
        );
        return 1;
      }
      throw error;
    }

    if (!installer.platform) {
      errOut("helm update: this is a Cloud Pod. Its helmd comes with the image that its host runs, see deploy/cloud-pods/README.md.");
      return 1;
    }
    const asset = daemonAsset(release, installer.platform);
    if (!asset) {
      errOut(
        `helm update: no helm/helmd release binary available for ${installer.platform} in ${release.tag}. See ${release.url}`,
      );
      return 1;
    }

    const sums = await releases.checksums(release);
    const finish = await installer.installDaemon(release, asset, sums, progress, { relaunch: false });
    if (installer.platform.startsWith("win32-")) {
      await finish();
      out(`Scheduled update v${currentVersion} -> ${release.tag} (${target}); swap completes as this command exits.`);
    } else {
      out(`Updated helm v${currentVersion} -> ${release.tag} (${target}).`);
    }

    const running = deps.probeLocalDaemon
      ? await deps.probeLocalDaemon()
      : await defaultProbeLocalDaemon(env, fetchImpl);
    if (running && running.version !== release.version) {
      out(
        `Note: local helmd v${running.version} is still running on 127.0.0.1:${running.port} — restart it to pick up ${release.tag}.`,
      );
    }

    return 0;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (isPermissionError(error)) {
      errOut(`helm update: permission denied (${msg}). Try running with elevated permissions (e.g. 'sudo helm update').`);
    } else {
      errOut(`helm update: ${msg}`);
    }
    return 1;
  }
}
