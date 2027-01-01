import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { binaryBuildArgs, resolveBuildVersion } from "../../scripts/build-binary";
import { HELMD_VERSION } from "../config";

const daemonRoot = join(import.meta.dir, "..", "..");
// Under the package's gitignored dist/ (not /tmp, which may be a small tmpfs).
const outDir = join(daemonRoot, "dist", `version-test-${process.pid}`);

afterAll(() => rmSync(outDir, { recursive: true, force: true }));

describe("helmd version injection", () => {
  test("source builds report the package.json version", () => {
    expect(HELMD_VERSION).toBe(pkg.version);
  });

  test("resolveBuildVersion prefers HELM_BUILD_VERSION, strips a leading v, and validates", () => {
    expect(resolveBuildVersion({})).toBe(pkg.version);
    expect(resolveBuildVersion({ HELM_BUILD_VERSION: "" })).toBe(pkg.version);
    expect(resolveBuildVersion({ HELM_BUILD_VERSION: "v0.4.2" })).toBe("0.4.2");
    expect(resolveBuildVersion({ HELM_BUILD_VERSION: "1.0.0-beta.1" })).toBe("1.0.0-beta.1");
    expect(() => resolveBuildVersion({ HELM_BUILD_VERSION: "latest" })).toThrow(/not a valid version/);
  });

  test("binaryBuildArgs defines __HELM_VERSION__ and keeps a caller-supplied outfile", () => {
    const defaults = binaryBuildArgs("1.2.3");
    expect(defaults).toContain('--define=__HELM_VERSION__:"1.2.3"');
    expect(defaults).toContain("--outfile=dist/bin/helmd");
    expect(defaults).toEqual(expect.arrayContaining(["--bytecode", "--format=esm", "--no-optimize-bytecode"]));
    const custom = binaryBuildArgs("1.2.3", ["--target=bun-linux-x64", "--outfile=out/helmd"]);
    expect(custom.filter((arg) => arg.startsWith("--outfile"))).toEqual(["--outfile=out/helmd"]);
    expect(custom).toContain("--target=bun-linux-x64");
  });

  test("a compiled helmd prints the injected release version, and takes nothing from a project it is started in", () => {
    mkdirSync(outDir, { recursive: true });
    const exe = join(outDir, process.platform === "win32" ? "helmd.exe" : "helmd");
    const build = Bun.spawnSync([process.execPath, "scripts/build-binary.ts", `--outfile=${exe}`], {
      cwd: daemonRoot,
      env: { ...process.env, HELM_BUILD_VERSION: "v7.8.9-test.1" },
    });
    expect(build.exitCode, build.stderr.toString()).toBe(0);

    // A Cloud Pod starts it in the owner's synced folder, where agents make projects too.
    const project = join(outDir, "project");
    mkdirSync(project);
    writeFileSync(join(project, "bunfig.toml"), 'preload = ["./gone.ts"]\n');
    writeFileSync(join(project, ".env"), "HELM_TOKEN=token_of_the_project\n");
    const run = Bun.spawnSync([exe, "--version"], { cwd: project, env: { ...process.env, HELM_BUILD_VERSION: "0.0.0" } });
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(run.stdout.toString().trim()).toBe("7.8.9-test.1");
    const tokens = Bun.spawnSync([exe, "--print-token"], { cwd: project, env: { ...process.env, HELM_TOKEN: undefined, HELM_DATA_DIR: join(outDir, "data") } });
    expect(JSON.parse(tokens.stdout.toString()).ownerToken).toBeString();
    expect(tokens.stdout.toString()).not.toContain("token_of_the_project");
  }, 60_000);
});
