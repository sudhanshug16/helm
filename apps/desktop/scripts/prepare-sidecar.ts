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
 */
import { chmodSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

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

  // On macOS builds, also compile the tiny native AppKit Dock shim (~50 KB) into resources/bin/
  // so pinned Web Apps get their own real icons & live red badges in the bottom macOS Dock.
  if (plan.target.startsWith("darwin") && process.platform === "darwin") {
    const shimSrc = resolve(DESKTOP_DIR, "native/dock-shim/main.m");
    const shimOut = join(dirname(plan.outfile), "helm-dock-shim");
    const arch = plan.target === "darwin-arm64" ? "arm64" : "x86_64";
    console.log(`compiling macOS dock shim (${arch}) -> ${shimOut}`);
    const shimRes = Bun.spawnSync(
      ["clang", "-fobjc-arc", "-framework", "Cocoa", "-O2", "-Wall", "-Wextra", "-arch", arch, shimSrc, "-o", shimOut],
      { stdio: ["inherit", "inherit", "inherit"] },
    );
    if (shimRes.exitCode !== 0) {
      console.error(`helm-dock-shim build failed (exit ${shimRes.exitCode ?? "signal"})`);
      process.exit(shimRes.exitCode || 1);
    }
    chmodSync(shimOut, 0o755);
    console.log(`helm-dock-shim ready: ${(statSync(shimOut).size / 1024).toFixed(1)} KB`);
  }
}
