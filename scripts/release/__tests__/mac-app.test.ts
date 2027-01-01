/** The Mac app (apps/mac) as the single macOS release artifact: its name, its compiler, and that Release requires it. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { desktopAsset, type Release } from "../../../packages/daemon/src/updates/release-client";

const root = join(import.meta.dir, "../../..");
const text = (path: string) => readFileSync(join(root, path), "utf8");

test("the Mac app ships under Helm_<version>_aarch64.dmg everywhere and omits HelmSmallApp", () => {
  const name = (version: string) => `Helm_${version}_aarch64.dmg`;
  const release = { version: "1.2.3", assets: new Map([[name("1.2.3"), { name: name("1.2.3"), url: "" }]]) } as unknown as Release;
  expect(desktopAsset(release, "darwin-arm64", "app")?.name).toBe(name("1.2.3"));
  const shell = name("${version}"), workflow = name("${VERSION}");
  expect(text("apps/mac/scripts/build.sh")).toContain(`image=$out/${shell}`);
  expect(text("apps/mac/src/install.blood")).toContain(`pub fn asset(version: str) -> str { "${shell}" }`);
  const yaml = text(".github/workflows/release.yml");
  const job = yaml.slice(yaml.indexOf("  release-macos:"), yaml.indexOf("  release-android:"));
  expect(job).toContain(workflow);
  expect(job).not.toContain("Helm-Small");
  expect(job).not.toContain("continue-on-error: true");
  // Required for handover from v0.2.25 Electron, whose checkMacApp rejects any Info.plist mentioning HelmSmallApp.
  expect(text("apps/mac/Info.plist")).not.toContain("HelmSmallApp");
  expect(text("apps/mac/Info.plist")).toContain("<key>LSMinimumSystemVersion</key><string>15.0</string>");
});

test("Release requires release-macos and release-linux (amd64 + arm64), tests Blood first, and has no Electron", () => {
  const yaml = text(".github/workflows/release.yml");
  expect(yaml).not.toMatch(/electron/i);
  const macJob = yaml.slice(yaml.indexOf("  release-macos:"), yaml.indexOf("  release-android:"));
  expect(macJob).toContain("blood test\n");
  expect(macJob.indexOf("blood test\n")).toBeLessThan(macJob.indexOf("apps/mac/scripts/build.sh"));

  const linuxJob = yaml.slice(yaml.indexOf("  release-linux:"), yaml.indexOf("  release-macos:"));
  expect(linuxJob).toContain("arch: amd64");
  expect(linuxJob).toContain("arch: arm64");
  expect(linuxJob).toContain("runner: ubuntu-24.04");
  expect(linuxJob).toContain("runner: ubuntu-24.04-arm");
  expect(linuxJob).toContain("appimage_arch: amd64");
  expect(linuxJob).toContain("appimage_arch: aarch64");
  expect(linuxJob).toContain("build-gtk4-layer-shell.sh");
  expect(linuxJob).not.toContain("libgtk4-layer-shell-dev");
  expect(linuxJob).not.toContain("Helm-Small");
  expect(linuxJob).not.toContain("continue-on-error: true");
  expect(linuxJob).toContain("blood test\n");
  expect(linuxJob.indexOf("blood test\n")).toBeLessThan(linuxJob.indexOf("apps/mac/scripts/build-linux.sh"));
  for (const check of ["try-linux.ts", "try-wayland-linux.ts", "try-step5-linux.ts", "verify-linux.sh", "try-handover-linux.ts"]) {
    expect(linuxJob).toContain(check);
  }

  const winJob = yaml.slice(yaml.indexOf("  release-windows:"), yaml.indexOf("  release-linux:"));
  expect(winJob).toContain('Helm_$($env:VERSION)_x64.exe');
  expect(winJob).toContain('Helm_$($env:VERSION)_x64.zip');
  expect(winJob).not.toContain("continue-on-error: true");
  expect(winJob).toContain("blood test\n");
  expect(winJob.indexOf("blood test\n")).toBeLessThan(winJob.indexOf("apps/mac/scripts/build-windows.ps1"));
  expect(winJob).toContain("verify-windows.ps1");

  const publish = yaml.slice(yaml.indexOf("  publish-release:"));
  expect(publish).toMatch(/needs:\s*\[[^\]]*release-macos[^\]]*\]/);
  expect(publish).toMatch(/needs:\s*\[[^\]]*release-linux[^\]]*\]/);
  expect(publish).toMatch(/needs:\s*\[[^\]]*release-windows[^\]]*\]/);

  const desktopPkg = text("apps/desktop/package.json");
  expect(desktopPkg).not.toMatch(/electron/i);
});

test("the compiler is the version that the app names, with a checksum for it", () => {
  const version = /toolchain: "([\d.]+)"/.exec(text("apps/mac/package.blood"))![1]!;
  const sums = text("apps/mac/blood.sha256");
  const ver = version.replaceAll(".", "\\.");
  for (const target of ["macos-arm64", "linux-x86_64", "linux-arm64"]) {
    expect(sums).toMatch(new RegExp(`^[0-9a-f]{64}  blood-${ver}-${target}\\.tar\\.gz$`, "m"));
  }
  expect(sums).toMatch(new RegExp(`^[0-9a-f]{64}  blood-${ver}-windows-x86_64\\.zip$`, "m"));
});
