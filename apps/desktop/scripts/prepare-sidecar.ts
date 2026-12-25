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
 * lets a bare modifier (Right Option, Fn, …) act as the Dictation hotkey (`electron/modifier-hotkey.ts`), and
 * `resources/bin/helm-screen-point`, the Accessibility element hit-tester behind Point & Ask
 * (`electron/screen-point-helper.ts`), and `resources/bin/helm-mac-panel.node`, the Node-API addon that
 * keeps Helm's floating panels from activating the app when clicked (`electron/mac-panel.ts`).
 */
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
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

/** Swift helpers compiled next to `helmd` for macOS targets (name = `scripts/<name>.swift` → `resources/bin/<name>`). */
export const MAC_SWIFT_HELPERS = ["helm-modifier-key", "helm-screen-point"] as const;
export type MacSwiftHelper = (typeof MAC_SWIFT_HELPERS)[number];

/** `swiftc` invocation for a macOS Swift helper; undefined when the target or host is not macOS. */
export function swiftHelperPlan(name: MacSwiftHelper, target: SidecarTarget, hostPlatform: string = process.platform, desktopDir = DESKTOP_DIR) {
  if (!target.startsWith("darwin") || hostPlatform !== "darwin") return undefined;
  const arch = target === "darwin-arm64" ? "arm64" : "x86_64";
  const outfile = join(desktopDir, "resources", "bin", name);
  const source = join(desktopDir, "scripts", `${name}.swift`);
  return {
    name,
    source,
    outfile,
    command: ["swiftc", "-O", "-target", `${arch}-apple-macos13.0`, "-o", outfile, source],
  };
}

/** `swiftc` invocation for the modifier-key helper; undefined when the target or host is not macOS. */
export function modifierKeyHelperPlan(target: SidecarTarget, hostPlatform: string = process.platform, desktopDir = DESKTOP_DIR) {
  const plan = swiftHelperPlan("helm-modifier-key", target, hostPlatform, desktopDir);
  return plan && { outfile: plan.outfile, command: plan.command };
}

/** `swiftc` invocation for the Point & Ask Accessibility hit-tester; undefined when the target or host is not macOS. */
export function screenPointHelperPlan(target: SidecarTarget, hostPlatform: string = process.platform, desktopDir = DESKTOP_DIR) {
  const plan = swiftHelperPlan("helm-screen-point", target, hostPlatform, desktopDir);
  return plan && { outfile: plan.outfile, command: plan.command };
}

/**
 * Cache path for one compiled macOS helper, or undefined when caching is off (`HELM_NATIVE_CACHE_DIR` unset, the
 * local default). Keyed by everything that decides the output: source bytes, compiler flags, compiler version.
 */
export function nativeCachePath(
  plan: { source: string; outfile: string; command: string[] },
  compilerVersion: string,
  cacheDir: string | undefined = process.env.HELM_NATIVE_CACHE_DIR,
): string | undefined {
  if (!cacheDir) return undefined;
  const flags = plan.command.filter((arg) => arg !== plan.source && arg !== plan.outfile);
  const key = createHash("sha256").update(JSON.stringify([flags, compilerVersion])).update(readFileSync(plan.source)).digest("hex");
  return join(cacheDir, `${basename(plan.outfile)}-${key}`);
}

/** Runs a helper's compiler, or copies the identical binary from `HELM_NATIVE_CACHE_DIR`. Returns the exit code. */
function compileNative(plan: { source: string; outfile: string; command: string[] }): number | null {
  const version = process.env.HELM_NATIVE_CACHE_DIR ? Bun.spawnSync([plan.command[0]!, "--version"]).stdout.toString() : "";
  const cached = version ? nativeCachePath(plan, version) : undefined;
  if (cached && existsSync(cached)) {
    copyFileSync(cached, plan.outfile);
    console.log(`${basename(plan.outfile)}: cached`);
    return 0;
  }
  const { exitCode } = Bun.spawnSync(plan.command, { stdio: ["inherit", "inherit", "inherit"] });
  if (cached && exitCode === 0 && existsSync(plan.outfile)) {
    mkdirSync(dirname(cached), { recursive: true });
    copyFileSync(plan.outfile, `${cached}.tmp`);
    renameSync(`${cached}.tmp`, cached);
  }
  return exitCode;
}

function buildSwiftHelper(name: MacSwiftHelper, target: SidecarTarget): void {
  const plan = swiftHelperPlan(name, target);
  if (!plan) {
    console.log(`${name}: skipped (${target} on ${process.platform}; needs a macOS target built on macOS)`);
    return;
  }
  if (!existsSync(plan.source)) throw new Error(`Missing ${plan.source}`);
  console.log(`${name} -> ${plan.outfile}`);
  const exitCode = compileNative(plan);
  if (exitCode !== 0 || !existsSync(plan.outfile)) {
    console.error(`${name} build failed (exit ${exitCode ?? "signal"})`);
    process.exit(exitCode || 1);
  }
  chmodSync(plan.outfile, 0o755);
}

/** Node-API addon (`scripts/helm-mac-panel.mm`) loaded by `electron/mac-panel.ts`. */
export const MAC_PANEL_ADDON = "helm-mac-panel.node";

/**
 * `clang++` invocation for the non-activating panel addon; undefined when the target or host is not macOS.
 * No node-gyp / Node headers: the addon declares the ABI-stable Node-API symbols it uses, which resolve
 * against Electron at load time (`-undefined dynamic_lookup`).
 */
export function macPanelAddonPlan(target: SidecarTarget, hostPlatform: string = process.platform, desktopDir = DESKTOP_DIR) {
  if (!target.startsWith("darwin") || hostPlatform !== "darwin") return undefined;
  const arch = target === "darwin-arm64" ? "arm64" : "x86_64";
  const outfile = join(desktopDir, "resources", "bin", MAC_PANEL_ADDON);
  const source = join(desktopDir, "scripts", "helm-mac-panel.mm");
  return {
    source,
    outfile,
    command: [
      "clang++", "-O2", "-std=c++17", "-ObjC++", "-fobjc-arc", "-bundle", "-undefined", "dynamic_lookup",
      "-target", `${arch}-apple-macos13.0`, "-framework", "Cocoa", "-o", outfile, source,
    ],
  };
}

function buildMacPanelAddon(target: SidecarTarget): void {
  const plan = macPanelAddonPlan(target);
  if (!plan) {
    console.log(`${MAC_PANEL_ADDON}: skipped (${target} on ${process.platform}; needs a macOS target built on macOS)`);
    return;
  }
  if (!existsSync(plan.source)) throw new Error(`Missing ${plan.source}`);
  console.log(`${MAC_PANEL_ADDON} -> ${plan.outfile}`);
  const exitCode = compileNative(plan);
  if (exitCode !== 0 || !existsSync(plan.outfile)) {
    console.error(`${MAC_PANEL_ADDON} build failed (exit ${exitCode ?? "signal"})`);
    process.exit(exitCode || 1);
  }
}

function buildModifierKeyHelper(target: SidecarTarget): void {
  buildSwiftHelper("helm-modifier-key", target);
}

function buildScreenPointHelper(target: SidecarTarget): void {
  buildSwiftHelper("helm-screen-point", target);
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
  buildScreenPointHelper(target);
  buildMacPanelAddon(target);

  // Bundle pre-installed browser extensions (uBlock Origin) into resources/extensions/ for extraResources.
  await prepareBundledExtensions(DESKTOP_DIR);
}
