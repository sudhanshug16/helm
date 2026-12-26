import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensureCliInPathAuto,
  getCliInstallStatus,
  inspectCliLink,
  installCliInPath,
  stableCliBinary,
  type CliShellRunner,
} from "../../electron/cli-install";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeFixture() {
  const root = mkdtempSync(join(tmpdir(), "helm-cli-install-"));
  tempDirs.push(root);
  const appBin = join(root, "Applications", "Helm.app", "Contents", "Resources", "bin");
  const home = join(root, "home");
  const systemBin = join(root, "usr-local-bin");
  mkdirSync(appBin, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(systemBin, { recursive: true });
  const binary = join(appBin, "helmd");
  writeFileSync(binary, "#!/bin/sh\necho helmd\n");
  chmodSync(binary, 0o755);
  return { root, binary, home, userBin: join(home, ".local", "bin"), systemBin };
}

describe("cli-install", () => {
  test("stableCliBinary accepts real executables and rejects Windows and ephemeral AppImage mounts", () => {
    const { binary, root } = makeFixture();
    expect(stableCliBinary(binary, { platform: "darwin", env: {} })).toBe(binary);
    expect(stableCliBinary(binary, { platform: "linux", env: {} })).toBe(binary);
    expect(stableCliBinary(binary, { platform: "win32", env: {} })).toBeUndefined();
    expect(stableCliBinary("/tmp/.mount_HelmAbc/resources/bin/helmd", { platform: "linux", env: {} })).toBeUndefined();
    expect(stableCliBinary(binary, { platform: "linux", env: { APPDIR: join(root, "Applications", "Helm.app") } })).toBeUndefined();
    expect(stableCliBinary(join(root, "missing"), { platform: "darwin", env: {} })).toBeUndefined();
  });

  test("inspectCliLink distinguishes missing, same, stale Helm symlinks, and foreign binaries", () => {
    const { binary, root } = makeFixture();
    const link = join(root, "helm");
    expect(inspectCliLink(link, binary)).toBe("missing");

    symlinkSync(binary, link);
    expect(inspectCliLink(link, binary)).toBe("same");

    // Stale symlink pointing to an older Helm.app path is still Helm-owned.
    rmSync(link);
    symlinkSync("/Applications/OldHelm.app/Contents/Resources/bin/helmd", link);
    expect(inspectCliLink(link, binary)).toBe("helm");

    // Foreign symlink (e.g. Kubernetes helm from Homebrew) must never be touched.
    rmSync(link);
    symlinkSync("/opt/homebrew/Cellar/helm/3.16.0/bin/helm", link);
    expect(inspectCliLink(link, binary)).toBe("foreign");

    // Regular file is foreign.
    rmSync(link);
    writeFileSync(link, "foreign binary");
    expect(inspectCliLink(link, binary)).toBe("foreign");
  });

  test("ensureCliInPathAuto links both ~/.local/bin and writable /usr/local/bin without clobbering foreign binaries", () => {
    const { binary, home, userBin, systemBin } = makeFixture();
    const status = ensureCliInPathAuto({
      binaryPath: binary,
      platform: "darwin",
      home,
      userBinDir: userBin,
      systemBinDir: systemBin,
    });

    expect(status.supported).toBe(true);
    expect(status.installed).toBe(true);
    expect(status.inSystemPath).toBe(true);
    expect(status.installedPath).toBe(join(systemBin, "helm"));
    expect(status.linkedPaths).toEqual([join(systemBin, "helm"), join(userBin, "helm")]);
    expect(readlinkSync(join(systemBin, "helm"))).toBe(binary);
    expect(readlinkSync(join(systemBin, "helmd"))).toBe(binary);
    expect(readlinkSync(join(userBin, "helm"))).toBe(binary);
    expect(readlinkSync(join(userBin, "helmd"))).toBe(binary);
  });

  test("ensureCliInPathAuto preserves a foreign helm binary (e.g. Kubernetes Helm) and standalone ~/.local/bin/helmd", () => {
    const { binary, home, userBin, systemBin } = makeFixture();
    mkdirSync(userBin, { recursive: true });
    // Foreign Kubernetes helm in /usr/local/bin/helm
    const foreignHelm = join(systemBin, "helm");
    writeFileSync(foreignHelm, "k8s-helm");
    // Standalone compiled helmd in ~/.local/bin/helmd
    const standaloneHelmd = join(userBin, "helmd");
    writeFileSync(standaloneHelmd, "standalone-helmd");

    const status = ensureCliInPathAuto({
      binaryPath: binary,
      platform: "darwin",
      home,
      userBinDir: userBin,
      systemBinDir: systemBin,
    });

    expect(readFileSync(foreignHelm, "utf8")).toBe("k8s-helm");
    expect(lstatSync(standaloneHelmd).isSymbolicLink()).toBe(false);
    expect(readFileSync(standaloneHelmd, "utf8")).toBe("standalone-helmd");
    expect(readlinkSync(join(userBin, "helm"))).toBe(binary);
    expect(status.installed).toBe(true);
    expect(status.inSystemPath).toBe(false);
    expect(status.conflictPath).toBe(foreignHelm);
    expect(status.installedPath).toBe(join(userBin, "helm"));
  });

  test("installCliInPath uses macOS osascript elevation when /usr/local/bin is missing or unwritable", async () => {
    const { binary, home, userBin, root } = makeFixture();
    // Non-existent system bin dir triggers elevated mkdir + ln -sfn on macOS.
    const missingSystemBin = join(root, "needs-sudo-bin");
    const calls: { program: string; args: string[] }[] = [];
    const runner: CliShellRunner = async (program, args) => {
      calls.push({ program, args });
      // Simulate the elevated shell script creating the dir and symlinks.
      mkdirSync(missingSystemBin, { recursive: true });
      symlinkSync(binary, join(missingSystemBin, "helm"));
      symlinkSync(binary, join(missingSystemBin, "helmd"));
      return { status: 0, stdout: "", stderr: "" };
    };

    const status = await installCliInPath({
      binaryPath: binary,
      platform: "darwin",
      home,
      userBinDir: userBin,
      systemBinDir: missingSystemBin,
      run: runner,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]!.program).toBe("/usr/bin/osascript");
    expect(calls[0]!.args[0]).toBe("-e");
    expect(calls[0]!.args[1]).toContain("with administrator privileges");
    expect(calls[0]!.args[1]).toContain(`ln -sfn '${binary}' '${join(missingSystemBin, "helm")}'`);
    expect(status.inSystemPath).toBe(true);
    expect(status.installedPath).toBe(join(missingSystemBin, "helm"));
    expect(readlinkSync(join(userBin, "helm"))).toBe(binary);
  });

  test("installCliInPath refuses elevation when a foreign helm occupies /usr/local/bin and reports cancel cleanly", async () => {
    const { binary, home, userBin, systemBin, root } = makeFixture();
    writeFileSync(join(systemBin, "helm"), "k8s-helm");
    let invoked = 0;
    const conflictStatus = await installCliInPath({
      binaryPath: binary,
      platform: "darwin",
      home,
      userBinDir: userBin,
      systemBinDir: systemBin,
      run: async () => { invoked++; return { status: 0, stdout: "", stderr: "" }; },
    });
    expect(invoked).toBe(0);
    expect(conflictStatus.conflictPath).toBe(join(systemBin, "helm"));
    expect(conflictStatus.inSystemPath).toBe(false);

    // User cancels macOS password prompt.
    const missingSys = join(root, "root-only-bin");
    const canceledStatus = await installCliInPath({
      binaryPath: binary,
      platform: "darwin",
      home,
      userBinDir: userBin,
      systemBinDir: missingSys,
      run: async () => ({ status: 1, stdout: "", stderr: "User canceled. (-128)" }),
    });
    expect(canceledStatus.installed).toBe(true);
    expect(canceledStatus.inSystemPath).toBe(false);
    expect(canceledStatus.detail).toContain("Canceled");
    expect(getCliInstallStatus({ binaryPath: binary, platform: "win32", home }).supported).toBe(false);
  });
});
