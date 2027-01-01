import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dir, "..", "install.sh");
const repo = "example/helm";
const version = "0.1.0";
const tag = "v" + version;
const daemon = "helmd-0.1.0-linux-x64.tar.gz";
const arm64Daemon = "helmd-0.1.0-linux-arm64.tar.gz";
const macDaemon = "helmd-0.1.0-darwin-arm64.tar.gz";
const appImage = "Helm_0.1.0_amd64.AppImage";
const arm64AppImage = "Helm_0.1.0_aarch64.AppImage";
const deb = "Helm_0.1.0_amd64.deb";
const arm64Deb = "Helm_0.1.0_arm64.deb";
const dmg = "Helm_0.1.0_aarch64.dmg";
const sums = "SHA256SUMS.txt";
const executable = "#!/bin/sh\nprintf 'mock helmd\\n'\n";
const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function releaseFixture() {
  const root = mkdtempSync(join(tmpdir(), "helm-install-test-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "install bin");
  const home = join(root, "home");
  const temp = join(root, "temp");
  const tools = join(root, "tools");
  for (const dir of [home, temp, tools]) mkdirSync(dir);
  const commands = [
    "awk", "bash", "cat", "cp", "gzip", "install", "jq", "ln", "mkdir", "mktemp", "mv",
    "perl", "python3", "readlink", "rm", "sha256sum", "shasum", "tar",
  ];
  for (const name of commands) {
    const path = Bun.which(name);
    if (path) symlinkSync(path, join(tools, name));
  }

  function shim(name: string, body: string) {
    writeFileSync(join(tools, name), "#!/usr/bin/env bash\nset -euo pipefail\n" + body + "\n", { mode: 0o755 });
  }

  // Use real curl against loopback while leaving the installer's GitHub URLs fixed.
  shim("curl", [
    'args=()',
    'while (( $# )); do',
    '  case "$1" in',
    '    --proto|--proto-redir) shift ;;',
    '    https://api.github.com/*) args+=("$MOCK_ORIGIN/${1#https://api.github.com/}") ;;',
    '    https://github.com/*) args+=("$MOCK_ORIGIN/${1#https://github.com/}") ;;',
    '    *) args+=("$1") ;;',
    '  esac',
    '  shift',
    'done',
    'exec "$REAL_CURL" "${args[@]}" --noproxy 127.0.0.1',
  ].join("\n"));
  shim("gh", 'exit 1');
  shim("uname", 'if [[ $1 == -s ]]; then echo "$MOCK_OS"; else echo "$MOCK_ARCH"; fi');
  if (!Bun.which("sha256sum")) shim("sha256sum", 'exec shasum -a 256 "$@"');

  writeFileSync(join(root, "helmd"), executable);
  const archive = join(root, daemon);
  checkedCommand(["tar", "-czf", archive, "-C", root, "helmd"]);
  const assets = new Map<string, Buffer>([[daemon, readFileSync(archive)]]);
  function checksum(name: string) {
    return Bun.CryptoHasher.hash("sha256", assets.get(name)!, "hex") + "  " + name + "\n";
  }
  function publish(manifest = [...assets.keys()].filter((name) => name !== sums).map(checksum).join("")) {
    assets.set(sums, Buffer.from(manifest));
  }
  publish();

  const requests: { path: string; auth: string | null; accept: string | null }[] = [];
  let requiredToken: string | undefined;
  const releaseApi = "/repos/" + repo + "/releases";
  const downloadDir = "/" + repo + "/releases/download/" + tag;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      const auth = req.headers.get("authorization");
      requests.push({ path, auth, accept: req.headers.get("accept") });
      if (requiredToken && auth !== "Bearer " + requiredToken) return new Response(null, { status: 404 });

      const entries = [...assets.keys()];
      if (path === releaseApi + "/latest" || path === releaseApi + "/tags/" + tag) {
        return Response.json({ tag_name: tag, assets: entries.map((name, index) => ({ name, id: index + 1 })) });
      }
      const asset = path.startsWith(releaseApi + "/assets/")
        ? entries[Number(path.split("/").at(-1)) - 1]
        : path.startsWith(downloadDir + "/")
          ? path.slice(downloadDir.length + 1)
          : undefined;
      const bytes = asset && assets.get(asset);
      return bytes ? new Response(bytes) : new Response(null, { status: 404 });
    },
  });
  cleanups.push(() => server.stop(true));

  async function run(args: string[], env: Record<string, string> = {}) {
    const proc = Bun.spawn(["bash", "-s", "--", "--repo", repo, "--bin-dir", bin, ...args], {
      cwd: root,
      stdin: Bun.file(script),
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
      env: {
        ...process.env,
        HOME: home,
        TMPDIR: temp,
        PATH: tools,
        REAL_CURL: Bun.which("curl")!,
        MOCK_ORIGIN: server.url.origin,
        MOCK_OS: "Linux",
        MOCK_ARCH: "x86_64",
        GH_TOKEN: "",
        GITHUB_TOKEN: "",
        ...env,
      },
    });
    const [stdout, stderr, exitCode] = await Promise.all([proc.stdout.text(), proc.stderr.text(), proc.exited]);
    expect(readdirSync(temp)).toEqual([]);
    return { stdout, stderr, exitCode };
  }

  return {
    root, home, bin, run, shim, requests, releaseApi, downloadDir, assets, checksum, publish,
    removeGh() { unlinkSync(join(tools, "gh")); },
    privateRelease(token: string) { requiredToken = token; },
  };
}

function checkedCommand(args: string[]) {
  const proc = Bun.spawnSync(args);
  if (proc.exitCode !== 0) throw new Error(args.join(" ") + ": " + proc.stderr.toString());
  return proc.stdout.toString();
}

describe("Helm installer", () => {
  test("prints help and rejects invalid flags before requesting a release", async () => {
    const fixture = releaseFixture();
    expect(await fixture.run(["--help"])).toMatchObject({ exitCode: 0, stdout: expect.stringContaining("--desktop-only") });
    for (const [flags, message] of [
      [["--unknown"], "Unknown option"],
      [["--version", "--daemon-only"], "Missing value for --version"],
      [["--version", "stable"], "Invalid version"],
      [["--daemon-only", "--desktop-only"], "mutually exclusive"],
      [["--repo", "invalid/path/name"], "Expected --repo <owner/name>"],
      [["--daemon-only", "--deb"], "--deb requires a Linux desktop install"],
    ] as const) {
      expect(await fixture.run([...flags])).toMatchObject({ exitCode: 1, stderr: expect.stringContaining(message) });
    }
    expect(fixture.requests).toEqual([]);
  });

  test("installs the latest daemon into a custom bin directory via bash stdin", async () => {
    const fixture = releaseFixture();
    const result = await fixture.run(["--daemon-only"]);
    expect(result).toMatchObject({ exitCode: 0, stderr: "", stdout: expect.stringContaining("export PATH=") });
    expect(checkedCommand([join(fixture.bin, "helmd")])).toBe("mock helmd\n");
    expect(checkedCommand([join(fixture.bin, "helm")])).toBe("mock helmd\n");
    expect(readdirSync(fixture.bin).sort()).toEqual(["helm", "helmd"]);
    expect(fixture.requests.map(({ path }) => path)).toEqual([
      fixture.releaseApi + "/latest",
      fixture.downloadDir + "/" + sums,
      fixture.downloadDir + "/" + daemon,
    ]);
  });

  test("replaces the AppImage for a pinned desktop-only install", async () => {
    const fixture = releaseFixture();
    mkdirSync(fixture.bin);
    writeFileSync(join(fixture.bin, "Helm.AppImage"), "old app");
    fixture.assets.set(appImage, Buffer.from(executable));
    fixture.publish();

    const result = await fixture.run(["--version", tag, "--desktop-only"]);
    expect(result).toMatchObject({ exitCode: 0, stderr: "", stdout: expect.stringContaining("Helm.AppImage") });
    expect(checkedCommand([join(fixture.bin, "Helm.AppImage")])).toBe("mock helmd\n");
    expect(readdirSync(fixture.bin)).toEqual(["Helm.AppImage"]);
    expect(fixture.requests.map(({ path }) => path)).toEqual(
      [sums, appImage].map((name) => fixture.downloadDir + "/" + name),
    );
  });

  test("records the version of an AppImage in the standard install location", async () => {
    const fixture = releaseFixture();
    fixture.assets.set(appImage, Buffer.from(executable));
    fixture.publish();
    const standardBin = join(fixture.home, ".local", "bin");
    expect(await fixture.run(["--bin-dir", standardBin, "--desktop-only"])).toMatchObject({ exitCode: 0, stderr: "" });
    expect(readFileSync(join(fixture.home, ".helm", "desktop-version"), "utf8")).toBe(version + "\n");
    expect(existsSync(join(standardBin, "Helm.AppImage"))).toBe(true);
  });

  test("hands the verified Debian package to apt-get", async () => {
    const fixture = releaseFixture();
    const log = join(fixture.root, "apt.log");
    fixture.assets.set(deb, Buffer.from("mock package"));
    fixture.publish();
    fixture.shim("sudo", '[[ $1 == -- ]]; shift; exec "$@"');
    fixture.shim("apt-get", [
      '[[ $1 == install && $2 == -y && -f $3 ]]',
      'printf "%s\n" "${3##*/}" > "$APT_LOG"',
      'cat -- "$3" >> "$APT_LOG"',
    ].join("\n"));
    expect(await fixture.run(["--desktop-only", "--deb"], { APT_LOG: log })).toMatchObject({ exitCode: 0, stderr: "" });
    expect(readFileSync(log, "utf8")).toBe(deb + "\nmock package");
    expect(existsSync(fixture.bin)).toBe(false);
  });

  test("rejects a tampered desktop download before replacing the existing daemon", async () => {
    const fixture = releaseFixture();
    mkdirSync(fixture.bin);
    writeFileSync(join(fixture.bin, "helmd"), "previous");
    fixture.assets.set(appImage, Buffer.from("original"));
    fixture.publish();
    fixture.assets.set(appImage, Buffer.from("tampered"));

    const result = await fixture.run([]);
    expect(result).toMatchObject({ exitCode: 1, stderr: expect.stringContaining("SHA-256 checksum mismatch for " + appImage) });
    expect(readFileSync(join(fixture.bin, "helmd"), "utf8")).toBe("previous");
    expect(readdirSync(fixture.bin)).toEqual(["helmd"]);
  });

  test("rejects missing or duplicate checksum entries", async () => {
    const fixture = releaseFixture();
    for (const manifest of ["", fixture.checksum(daemon).repeat(2)]) {
      fixture.publish(manifest);
      expect(await fixture.run(["--daemon-only"])).toMatchObject({
        exitCode: 1,
        stderr: expect.stringContaining("Expected one valid SHA-256 checksum for " + daemon),
      });
      expect(existsSync(fixture.bin)).toBe(false);
    }
  });

  test("downloads private release assets through the token API without gh", async () => {
    const fixture = releaseFixture();
    fixture.privateRelease("mock-token");
    expect(await fixture.run(["--daemon-only"])).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("For a private repo, run 'gh auth login' or set GH_TOKEN or GITHUB_TOKEN"),
    });
    fixture.removeGh();
    fixture.requests.length = 0;
    expect(await fixture.run(["--daemon-only", "--version", tag], { GITHUB_TOKEN: "mock-token" })).toMatchObject({
      exitCode: 0,
      stderr: "",
    });
    expect(fixture.requests).toEqual([
      { path: fixture.releaseApi + "/tags/" + tag, auth: "Bearer mock-token", accept: "application/vnd.github+json" },
      { path: fixture.releaseApi + "/assets/2", auth: "Bearer mock-token", accept: "application/octet-stream" },
      { path: fixture.releaseApi + "/assets/1", auth: "Bearer mock-token", accept: "application/octet-stream" },
    ]);
    expect(checkedCommand([join(fixture.bin, "helmd")])).toBe("mock helmd\n");
  });

  test("stages the macOS app, clears attributes, and detaches the disk image", async () => {
    const fixture = releaseFixture();
    const appDir = join(fixture.root, "custom applications");
    const app = join(appDir, "Helm.app");
    const log = join(fixture.root, "mac.log");
    fixture.assets.set(macDaemon, fixture.assets.get(daemon)!);
    fixture.assets.set(dmg, Buffer.from("mock disk image"));
    fixture.publish();
    fixture.shim("sw_vers", 'printf "%s\\n" "${MOCK_MACOS_VERSION:-15.4}"');
    fixture.shim("hdiutil", [
      'echo "$1" >> "$MAC_LOG"',
      'if [[ $1 == attach ]]; then',
      '  [[ $2 == -nobrowse && $3 == -quiet && $4 == -mountpoint ]]',
      '  mkdir -- "$5/Helm.app"',
      '  printf "new app" > "$5/Helm.app/version"',
      'fi',
    ].join("\n"));
    fixture.shim("ditto", 'cp -R -- "$1" "$2"');
    fixture.shim("xattr", [
      '[[ $1 == -cr && -e $2 ]]',
      'echo "xattr" >> "$MAC_LOG"',
      '[[ ${FAIL_XATTR:-} != 1 || ! -d $2 ]]',
    ].join("\n"));
    mkdirSync(app, { recursive: true });
    writeFileSync(join(app, "old"), "old app");

    const mac = { MOCK_OS: "Darwin", MOCK_ARCH: "arm64", MAC_LOG: log };
    expect(await fixture.run(["--app-dir", appDir], { ...mac, MOCK_MACOS_VERSION: "14.7.1" })).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("requires macOS 15 or newer (this Mac is running macOS 14.7.1)"),
    });
    expect(readdirSync(app)).toEqual(["old"]);
    expect(await fixture.run(["--app-dir", appDir], { ...mac, FAIL_XATTR: "1" })).toMatchObject({
      exitCode: 1,
      stderr: expect.stringContaining("Could not clear extended attributes on Helm.app"),
    });
    expect(readdirSync(app)).toEqual(["old"]);
    expect(await fixture.run(["--app-dir", appDir], mac)).toMatchObject({
      exitCode: 0,
      stdout: expect.stringContaining("open -a Helm"),
    });
    expect(readFileSync(join(app, "version"), "utf8")).toBe("new app");
    expect(readdirSync(app)).toEqual(["version"]);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      "xattr", "attach", "xattr", "detach",
      "xattr", "attach", "xattr", "detach",
    ]);
  });

  test("supports --cli-only alias, Linux arm64 desktop and CLI installs, and never clobbers a foreign helm binary", async () => {
    const fixture = releaseFixture();
    const log = join(fixture.root, "apt-arm64.log");
    fixture.assets.set(arm64Daemon, fixture.assets.get(daemon)!);
    fixture.assets.set(arm64AppImage, Buffer.from(executable));
    fixture.assets.set(arm64Deb, Buffer.from("mock arm64 deb"));
    fixture.publish();

    // Linux aarch64 default install gets helmd + aarch64 AppImage.
    const armDesktop = await fixture.run([], { MOCK_ARCH: "aarch64" });
    expect(armDesktop).toMatchObject({ exitCode: 0, stderr: "", stdout: expect.stringContaining("Helm.AppImage") });
    expect(fixture.requests.some(({ path }) => path === fixture.downloadDir + "/" + arm64AppImage)).toBe(true);

    // Linux aarch64 --deb hands the arm64 .deb to apt-get.
    fixture.shim("sudo", '[[ $1 == -- ]]; shift; exec "$@"');
    fixture.shim("apt-get", [
      '[[ $1 == install && $2 == -y && -f $3 ]]',
      'printf "%s\n" "${3##*/}" > "$APT_LOG"',
    ].join("\n"));
    expect(await fixture.run(["--desktop-only", "--deb"], { MOCK_ARCH: "aarch64", APT_LOG: log })).toMatchObject({ exitCode: 0, stderr: "" });
    expect(readFileSync(log, "utf8")).toBe(arm64Deb + "\n");

    // Linux aarch64 with --cli-only installs helmd + helm symlink cleanly.
    const armRes = await fixture.run(["--cli-only"], { MOCK_ARCH: "aarch64" });
    expect(armRes).toMatchObject({ exitCode: 0, stderr: "" });
    expect(checkedCommand([join(fixture.bin, "helmd")])).toBe("mock helmd\n");
    expect(checkedCommand([join(fixture.bin, "helm")])).toBe("mock helmd\n");
    expect(fixture.requests.some(({ path }) => path === fixture.downloadDir + "/" + arm64Daemon)).toBe(true);

    // Foreign `helm` binary (e.g. Kubernetes Helm) is never overwritten.
    unlinkSync(join(fixture.bin, "helm"));
    writeFileSync(join(fixture.bin, "helm"), "#!/bin/sh\necho k8s-helm\n", { mode: 0o755 });
    const k8sRes = await fixture.run(["--cli-only"]);
    expect(k8sRes).toMatchObject({
      exitCode: 0,
      stderr: expect.stringContaining("not managed by Helm"),
    });
    expect(checkedCommand([join(fixture.bin, "helm")])).toBe("k8s-helm\n");
    expect(checkedCommand([join(fixture.bin, "helmd")])).toBe("mock helmd\n");
  });
});
