/**
 * Compiles `helmd` as the Tauri sidecar Helm Desktop bundles (`bundle.externalBin: ["binaries/helmd"]`).
 *
 *   bun scripts/prepare-sidecar.ts [--target <rust-triple>]
 *
 * Tauri expects `src-tauri/binaries/helmd-<rust-triple>[.exe]` and installs it beside the app as
 * `helmd[.exe]`. Without `--target` the host triple is used (local `tauri build`). The release
 * version is forwarded through HELM_BUILD_VERSION to `packages/daemon/scripts/build-binary.ts`.
 */
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const SIDECAR_TARGETS = {
  "aarch64-apple-darwin": "bun-darwin-arm64",
  "x86_64-apple-darwin": "bun-darwin-x64",
  "x86_64-unknown-linux-gnu": "bun-linux-x64",
  "x86_64-pc-windows-msvc": "bun-windows-x64",
} as const;

export type SidecarTarget = keyof typeof SIDECAR_TARGETS;

const DESKTOP_DIR = resolve(import.meta.dir, "..");
const DAEMON_BUILD = resolve(DESKTOP_DIR, "../../packages/daemon/scripts/build-binary.ts");

export function isSidecarTarget(value: string): value is SidecarTarget {
  return Object.hasOwn(SIDECAR_TARGETS, value);
}

/** Rust triple for the machine running this script. */
export function hostTarget(platform: string = process.platform, arch: string = process.arch): SidecarTarget {
  const key = `${platform}/${arch}`;
  const triple = ({
    "darwin/arm64": "aarch64-apple-darwin",
    "darwin/x64": "x86_64-apple-darwin",
    "linux/x64": "x86_64-unknown-linux-gnu",
    "win32/x64": "x86_64-pc-windows-msvc",
  } as Record<string, SidecarTarget>)[key];
  if (!triple) throw new Error(`No helmd sidecar target for host ${key}. Supported: ${Object.keys(SIDECAR_TARGETS).join(", ")}`);
  return triple;
}

/** `--target X` / `--target=X`; undefined when absent. */
export function parseTargetArg(argv: string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--target") {
      const value = argv[i + 1];
      if (!value || value.startsWith("--")) throw new Error("--target needs a Rust target triple");
      return value;
    }
    if (arg.startsWith("--target=")) return arg.slice("--target=".length);
  }
  return undefined;
}

export function sidecarPlan(target: SidecarTarget, desktopDir = DESKTOP_DIR) {
  const exe = target.includes("windows") ? ".exe" : "";
  return {
    target,
    bunTarget: SIDECAR_TARGETS[target],
    outfile: join(desktopDir, "src-tauri", "binaries", `helmd-${target}${exe}`),
  };
}

if (import.meta.main) {
  const requested = parseTargetArg(process.argv.slice(2));
  if (requested && !isSidecarTarget(requested)) {
    console.error(`Unsupported target '${requested}'. Supported: ${Object.keys(SIDECAR_TARGETS).join(", ")}`);
    process.exit(1);
  }
  const plan = sidecarPlan(requested ?? hostTarget());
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
}
