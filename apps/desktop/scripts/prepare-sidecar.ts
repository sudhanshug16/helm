/**
 * Compiles the `helmd` sidecar Helm Desktop bundles.
 *
 *   bun scripts/prepare-sidecar.ts [--target darwin-arm64|darwin-x64|linux-x64|windows-x64]
 *
 * Writes `resources/bin/helmd` (`helmd.exe` on Windows); electron-builder ships that directory as
 * `<app resources>/bin` (`extraResources` in electron-builder.yml), where `electron/sidecar.ts`
 * finds it. Without `--target` the host platform is used. Older Rust-triple targets
 * (`aarch64-apple-darwin`, …) are still accepted. The release version is forwarded through
 * HELM_BUILD_VERSION to `packages/daemon/scripts/build-binary.ts`.
 *
 * macOS targets built on a Mac also get `resources/bin/helm-modifier-key`, the CGEventTap helper that
 * lets a bare modifier (Right Option, Fn, …) act as the Dictation hotkey (`electron/modifier-hotkey.ts`).
 */
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { prepareBundledExtensions } from "./prepare-extensions";

export const SIDECAR_TARGETS = {
  "darwin-arm64": "bun-darwin-arm64",
  "darwin-x64": "bun-darwin-x64",
  "linux-x64": "bun-linux-x64",
  "windows-x64": "bun-windows-x64",
} as const;

export type SidecarTarget = keyof typeof SIDECAR_TARGETS;

/** Rust triples used by the former Tauri build, mapped to the new target names. */
const TARGET_ALIASES: Record<string, SidecarTarget> = {
  "aarch64-apple-darwin": "darwin-arm64",
  "x86_64-apple-darwin": "darwin-x64",
  "x86_64-unknown-linux-gnu": "linux-x64",
  "x86_64-pc-windows-msvc": "windows-x64",
  "win32-x64": "windows-x64",
};

const DESKTOP_DIR = resolve(import.meta.dir, "..");
const DAEMON_BUILD = resolve(DESKTOP_DIR, "../../packages/daemon/scripts/build-binary.ts");

export function isSidecarTarget(value: string): value is SidecarTarget {
  return Object.hasOwn(SIDECAR_TARGETS, value);
}

/** Canonical target for a name or alias; undefined when unsupported. */
export function resolveTarget(value: string): SidecarTarget | undefined {
  return isSidecarTarget(value) ? value : TARGET_ALIASES[value];
}

/** Target for the machine running this script. */
export function hostTarget(platform: string = process.platform, arch: string = process.arch): SidecarTarget {
  const target = resolveTarget(`${platform === "win32" ? "windows" : platform}-${arch}`);
  if (!target) throw new Error(`No helmd sidecar target for host ${platform}/${arch}. Supported: ${Object.keys(SIDECAR_TARGETS).join(", ")}`);
  return target;
}

/** `--target X` / `--target=X`; undefined when absent. */
export function parseTargetArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--target") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--target needs a value (darwin-arm64, linux-x64, windows-x64, …)");
      return value;
    }
    if (arg.startsWith("--target=")) return arg.slice("--target=".length);
  }
  return undefined;
}

export function sidecarPlan(target: SidecarTarget, desktopDir = DESKTOP_DIR) {
  const exe = target.startsWith("windows") ? ".exe" : "";
  return {
    target,
    bunTarget: SIDECAR_TARGETS[target],
    outfile: join(desktopDir, "resources", "bin", `helmd${exe}`),
  };
}

const MODIFIER_KEY_SOURCE = join(DESKTOP_DIR, "scripts", "helm-modifier-key.swift");

/** `swiftc` invocation for the modifier-key helper; undefined when the target or host is not macOS. */
export function modifierKeyHelperPlan(target: SidecarTarget, hostPlatform: string = process.platform, desktopDir = DESKTOP_DIR) {
  if (!target.startsWith("darwin") || hostPlatform !== "darwin") return undefined;
  const arch = target === "darwin-arm64" ? "arm64" : "x86_64";
  const outfile = join(desktopDir, "resources", "bin", "helm-modifier-key");
  return {
    outfile,
    command: ["swiftc", "-O", "-target", `${arch}-apple-macos13.0`, "-o", outfile, join(desktopDir, "scripts", "helm-modifier-key.swift")],
  };
}

function buildModifierKeyHelper(target: SidecarTarget): void {
  const plan = modifierKeyHelperPlan(target);
  if (!plan) {
    console.log(`helm-modifier-key: skipped (${target} on ${process.platform}; needs a macOS target built on macOS)`);
    return;
  }
  if (!existsSync(MODIFIER_KEY_SOURCE)) throw new Error(`Missing ${MODIFIER_KEY_SOURCE}`);
  console.log(`helm-modifier-key -> ${plan.outfile}`);
  const result = Bun.spawnSync(plan.command, { stdio: ["inherit", "inherit", "inherit"] });
  if (result.exitCode !== 0 || !existsSync(plan.outfile)) {
    console.error(`helm-modifier-key build failed (exit ${result.exitCode ?? "signal"})`);
    process.exit(result.exitCode || 1);
  }
  chmodSync(plan.outfile, 0o755);
}

if (import.meta.main) {
  const requested = parseTargetArg(process.argv.slice(2));
  const target = requested ? resolveTarget(requested) : hostTarget();
  if (!target) {
    console.error(`Unsupported target '${requested}'. Supported: ${Object.keys(SIDECAR_TARGETS).join(", ")}`);
    process.exit(1);
  }
  const plan = sidecarPlan(target);
  // One binary per build: drop a stale binary for another platform.
  rmSync(dirname(plan.outfile), { recursive: true, force: true });
  mkdirSync(dirname(plan.outfile), { recursive: true });
  console.log(`helmd sidecar ${plan.target} (${plan.bunTarget}) -> ${plan.outfile}`);
  const result = Bun.spawnSync([process.execPath, DAEMON_BUILD, `--target=${plan.bunTarget}`, `--outfile=${plan.outfile}`], {
    cwd: dirname(dirname(DAEMON_BUILD)),
    env: { ...process.env, ...(process.env.HELM_BUILD_VERSION && { HELM_BUILD_VERSION: process.env.HELM_BUILD_VERSION }) },
    stdio: ["inherit", "inherit", "inherit"],
  });
  if (result.exitCode !== 0) {
    console.error(`helmd build failed (exit ${result.exitCode ?? "signal"})`);
    process.exit(result.exitCode || 1);
  }
  if (!existsSync(plan.outfile) || statSync(plan.outfile).size === 0) {
    console.error(`helmd build produced no binary at ${plan.outfile}`);
    process.exit(1);
  }
  if (process.platform !== "win32") chmodSync(plan.outfile, 0o755);
  console.log(`helmd sidecar ready: ${(statSync(plan.outfile).size / 1024 / 1024).toFixed(1)} MB`);

  buildModifierKeyHelper(target);

  // Bundle pre-installed browser extensions (uBlock Origin) into resources/extensions/ for extraResources.
  await prepareBundledExtensions(DESKTOP_DIR);
}
