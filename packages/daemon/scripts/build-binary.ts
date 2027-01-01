/**
 * Compiles the standalone `helmd` binary with the release version baked in.
 *
 *   HELM_BUILD_VERSION=0.2.0 bun scripts/build-binary.ts [--target=bun-linux-x64] [--outfile=...]
 *
 * The version comes from HELM_BUILD_VERSION (set by the release workflow) and falls back to
 * package.json. It is substituted for `__HELM_VERSION__` at bundle time, so the binary reports it
 * via `helmd --version` regardless of the environment it later runs in. Extra arguments are
 * forwarded to `bun build` (spawned with an argv array, so no shell quoting differs per OS).
 */
import { join } from "node:path";
import pkg from "../package.json" with { type: "json" };

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;

export function resolveBuildVersion(env: Record<string, string | undefined> = process.env): string {
  const raw = env.HELM_BUILD_VERSION?.trim();
  const version = raw ? raw.replace(/^v/, "") : pkg.version;
  if (!SEMVER.test(version)) throw new Error(`HELM_BUILD_VERSION '${raw}' is not a valid version (expected X.Y.Z[-pre])`);
  return version;
}

export function binaryBuildArgs(version: string, extra: string[] = []): string[] {
  const args = [
    "build",
    "./src/bin.ts",
    "--compile",
    "--minify",
    "--sourcemap",
    // Precompiled code: helmd spends most of its start-up parsing itself. Bun's optimizer adds no speed here and
    // can abort the build (oven-sh/bun#44926).
    "--bytecode",
    "--format=esm",
    "--no-optimize-bytecode",
    // helmd runs in folders with other people's projects, a Cloud Pod's even in the synced one. Without these, a bunfig.toml
    // there can keep it from starting and run code in it, and an .env changes its settings.
    "--no-compile-autoload-bunfig",
    "--no-compile-autoload-dotenv",
    `--define=__HELM_VERSION__:${JSON.stringify(version)}`,
  ];
  if (!extra.some((arg) => arg === "--outfile" || arg.startsWith("--outfile="))) args.push("--outfile=dist/bin/helmd");
  return [...args, ...extra];
}

if (import.meta.main) {
  const version = resolveBuildVersion();
  const args = binaryBuildArgs(version, process.argv.slice(2));
  console.log(`helmd ${version}: bun ${args.join(" ")}`);
  const result = Bun.spawnSync([process.execPath, ...args], { cwd: join(import.meta.dir, ".."), stdio: ["inherit", "inherit", "inherit"] });
  process.exit(result.exitCode ?? 1);
}
