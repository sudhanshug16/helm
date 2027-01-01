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
  test("stableCliBinary accepts real executables and rejects ephemeral AppImage mounts", () => {
    const { binary, root } = makeFixture();
    expect(stableCliBinary(binary, {})).toBe(binary);
    expect(stableCliBinary("/tmp/.mount_HelmAbc/resources/bin/helmd", {})).toBeUndefined();
    expect(stableCliBinary(binary, { APPDIR: join(root, "Applications", "Helm.app") })).toBeUndefined();
    expect(stableCliBinary(join(root, "missing"), {})).toBeUndefined();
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
      platform: "linux",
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
      platform: "linux",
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

  test("installCliInPath links user bin and respects foreign /usr/local/bin/helm without elevation on Linux", async () => {
    const { binary, home, userBin, systemBin, root } = makeFixture();
    writeFileSync(join(systemBin, "helm"), "k8s-helm");
    const conflictStatus = await installCliInPath({
      binaryPath: binary,
      platform: "linux",
      home,
      userBinDir: userBin,
      systemBinDir: systemBin,
    });
    expect(conflictStatus.conflictPath).toBe(join(systemBin, "helm"));
    expect(conflictStatus.inSystemPath).toBe(false);
    expect(readlinkSync(join(userBin, "helm"))).toBe(binary);

    const missingSys = join(root, "root-only-bin");
    expect(getCliInstallStatus({ binaryPath: join(root, "missing"), home, systemBinDir: missingSys }).supported).toBe(false);
  });
});
