import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UpdateInstaller } from "./installer";
import { CHECKSUM_NAME, type Release, ReleaseClient } from "./release-client";
import { runUpdateCli } from "./update-cli";

const REPO = "sudhanshug16/helm";
const temp: string[] = [];

afterEach(async () => {
  await Promise.all(temp.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeTempDir(prefix = "helm-update-cli-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  temp.push(dir);
  return dir;
}

const sha256 = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

async function buildDaemonTarGz(dir: string, content: string): Promise<{ bytes: Buffer; hash: string }> {
  const srcDir = await mkdtemp(join(dir, "src-"));
  await writeFile(join(srcDir, "helmd"), content, { mode: 0o755 });
  const archive = join(srcDir, "helmd.tar.gz");
  expect(spawnSync("tar", ["-czf", archive, "-C", srcDir, "helmd"]).status).toBe(0);
  const bytes = await readFile(archive);
  await rm(srcDir, { recursive: true, force: true });
  return { bytes, hash: sha256(bytes) };
}

function makeFakeReleaseFetch(opts: {
  repo?: string;
  tag: string;
  assets: Record<string, Buffer>;
  onRequest?: (url: string, headers: Headers) => void;
}): typeof fetch {
  const repo = opts.repo ?? REPO;
  const sumsLines = Object.entries(opts.assets).map(([name, buf]) => `${sha256(buf)}  ${name}`);
  const sumsBuf = Buffer.from(`${sumsLines.join("\n")}\n`, "utf8");
  const allAssets: Record<string, Buffer> = { ...opts.assets, [CHECKSUM_NAME]: sumsBuf };

  const assetEntries = Object.keys(allAssets).map((name, idx) => ({
    name,
    id: idx + 1,
    browser_download_url: `https://github.com/${repo}/releases/download/${opts.tag}/${name}`,
  }));

  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const headers = new Headers(init?.headers);
    opts.onRequest?.(url, headers);

    if (url === `https://api.github.com/repos/${repo}/releases/latest` ||
        url === `https://api.github.com/repos/${repo}/releases/tags/${encodeURIComponent(opts.tag)}`) {
      return Response.json({
        tag_name: opts.tag,
        draft: false,
        prerelease: false,
        assets: assetEntries,
      });
    }

    const apiAssetMatch = url.match(new RegExp(`^https://api\\.github\\.com/repos/${repo.replace("/", "\\/")}/releases/assets/(\\d+)$`));
    if (apiAssetMatch) {
      const id = Number(apiAssetMatch[1]);
      const found = assetEntries.find((a) => a.id === id);
      if (found) return new Response(allAssets[found.name]!, { status: 200 });
    }

    const dlPrefix = `https://github.com/${repo}/releases/download/${opts.tag}/`;
    if (url.startsWith(dlPrefix)) {
      const name = url.slice(dlPrefix.length);
      if (name in allAssets) {
        const buf = allAssets[name]!;
        return new Response(buf, { status: 200, headers: { "content-length": String(buf.length) } });
      }
    }

    return new Response(`Not found: ${url}`, { status: 404 });
  };
  return fn as typeof fetch;
}

describe("helm update CLI", () => {
  test("--help, unknown options, and invalid repo/version flags", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runUpdateCli(["--help"], { stdout: (l) => out.push(l), stderr: (l) => err.push(l) });
    expect(code).toBe(0);
    expect(out.join("\n")).toContain("helm update");
    expect(out.join("\n")).toContain("--check");
    expect(err).toEqual([]);

    const badOptErr: string[] = [];
    expect(await runUpdateCli(["--bogus"], { stdout: () => {}, stderr: (l) => badOptErr.push(l) })).toBe(1);
    expect(badOptErr.join("\n")).toContain("Unknown option '--bogus'");

    const badRepoErr: string[] = [];
    expect(await runUpdateCli(["--repo", "not a repo"], { stdout: () => {}, stderr: (l) => badRepoErr.push(l) })).toBe(1);
    expect(badRepoErr.length).toBeGreaterThan(0);

    const badVerErr: string[] = [];
    expect(await runUpdateCli(["--version", "not-semver"], { stdout: () => {}, stderr: (l) => badVerErr.push(l) })).toBe(1);
    expect(badVerErr.length).toBeGreaterThan(0);
  });

  test("--check reports update available, up to date, and ahead without modifying disk", async () => {
    const fetchMock = makeFakeReleaseFetch({
      tag: "v0.1.127",
      assets: { "helmd-0.1.127-linux-x64.tar.gz": Buffer.from("unused") },
    });

    const availOut: string[] = [];
    expect(
      await runUpdateCli(["--check"], {
        currentVersion: "0.1.126",
        fetch: fetchMock,
        env: {},
        stdout: (l) => availOut.push(l),
        stderr: () => {},
      }),
    ).toBe(0);
    expect(availOut.join("\n")).toContain("Update available: v0.1.126 -> v0.1.127");
    expect(availOut.join("\n")).toContain("Run 'helm update' to install.");

    const sameOut: string[] = [];
    expect(
      await runUpdateCli(["--check"], {
        currentVersion: "0.1.127",
        fetch: fetchMock,
        env: {},
        stdout: (l) => sameOut.push(l),
        stderr: () => {},
      }),
    ).toBe(0);
    expect(sameOut.join("\n")).toContain("is up to date (v0.1.127)");

    const aheadOut: string[] = [];
    expect(
      await runUpdateCli(["--check"], {
        currentVersion: "0.2.0",
        fetch: fetchMock,
        env: {},
        stdout: (l) => aheadOut.push(l),
        stderr: () => {},
      }),
    ).toBe(0);
    expect(aheadOut.join("\n")).toContain("is ahead of latest release v0.1.127");
  });

  test("standalone Unix update atomically replaces helmd, preserves/creates helm symlink, never spawns a daemon, and respects foreign helm", async () => {
    const root = await makeTempDir();
    const binDir = join(root, "bin");
    await mkdir(binDir, { recursive: true });
    const helmdPath = join(binDir, "helmd");
    await writeFile(helmdPath, "old-helmd-0.1.126", { mode: 0o755 });

    const { bytes } = await buildDaemonTarGz(root, "new-helmd-0.1.127");
    const authHeaders: string[] = [];
    const fetchMock = makeFakeReleaseFetch({
      tag: "v0.1.127",
      assets: { "helmd-0.1.127-linux-arm64.tar.gz": bytes },
      onRequest: (_url, headers) => {
        const auth = headers.get("authorization");
        if (auth) authHeaders.push(auth);
      },
    });

    const detachedCalls: string[][] = [];
    const out: string[] = [];
    const err: string[] = [];
    const code = await runUpdateCli([], {
      currentVersion: "0.1.126",
      env: { GH_TOKEN: "ghp_test_token" },
      fetch: fetchMock,
      installerHooks: {
        platform: "linux",
        arch: "arm64",
        home: root,
        execPath: helmdPath,
        detached: async (cmd, args) => {
          detachedCalls.push([cmd, ...args]);
        },
      },
      probeLocalDaemon: async () => ({ version: "0.1.126", port: 4242 }),
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(await readFile(helmdPath, "utf8")).toBe("new-helmd-0.1.127");
    if (process.platform !== "win32") {
      expect((await stat(helmdPath)).mode & 0o111).toBeGreaterThan(0);
      expect((await lstat(join(binDir, "helm"))).isSymbolicLink()).toBe(true);
      expect(await readlink(join(binDir, "helm"))).toBe("helmd");
    }
    // Must NEVER spawn a daemon on CLI update.
    expect(detachedCalls).toEqual([]);
    // Forwarded GH_TOKEN for auth.
    expect(authHeaders).toContain("Bearer ghp_test_token");
    // Reports update + running daemon restart reminder.
    expect(out.join("\n")).toContain(`Updated helm v0.1.126 -> v0.1.127 (${helmdPath}).`);
    expect(out.join("\n")).toContain("Note: local helmd v0.1.126 is still running on 127.0.0.1:4242");

    // Re-running without --force exits 0 as already up to date.
    const alreadyOut: string[] = [];
    expect(
      await runUpdateCli([], {
        currentVersion: "0.1.127",
        env: {},
        fetch: fetchMock,
        installerHooks: { platform: "linux", arch: "arm64", home: root, execPath: helmdPath },
        probeLocalDaemon: async () => null,
        stdout: (l) => alreadyOut.push(l),
        stderr: () => {},
      }),
    ).toBe(0);
    expect(alreadyOut.join("\n")).toContain("already up to date");

    // Foreign Kubernetes `helm` regular file is never clobbered on --force update.
    await rm(join(binDir, "helm"));
    await writeFile(join(binDir, "helm"), "kubernetes-helm-binary");
    const forceOut: string[] = [];
    expect(
      await runUpdateCli(["--force"], {
        currentVersion: "0.1.127",
        env: {},
        fetch: fetchMock,
        installerHooks: { platform: "linux", arch: "arm64", home: root, execPath: helmdPath },
        probeLocalDaemon: async () => null,
        stdout: (l) => forceOut.push(l),
        stderr: () => {},
      }),
    ).toBe(0);
    expect(await readFile(join(binDir, "helm"), "utf8")).toBe("kubernetes-helm-binary");
  });

  test("--version allows installing a specific/older release tag", async () => {
    const root = await makeTempDir();
    const helmdPath = join(root, "helmd");
    await writeFile(helmdPath, "v0.1.127-binary", { mode: 0o755 });

    const { bytes } = await buildDaemonTarGz(root, "v0.1.125-binary");
    const fetchMock = makeFakeReleaseFetch({
      tag: "v0.1.125",
      assets: { "helmd-0.1.125-linux-x64.tar.gz": bytes },
    });

    const out: string[] = [];
    const code = await runUpdateCli(["--version", "0.1.125"], {
      currentVersion: "0.1.127",
      env: {},
      fetch: fetchMock,
      installerHooks: { platform: "linux", arch: "x64", home: root, execPath: helmdPath },
      probeLocalDaemon: async () => null,
      stdout: (l) => out.push(l),
      stderr: () => {},
    });

    expect(code).toBe(0);
    expect(await readFile(helmdPath, "utf8")).toBe("v0.1.125-binary");
    expect(out.join("\n")).toContain("Updated helm v0.1.127 -> v0.1.125");
  });

  test("macOS bundled inside /Applications/Helm.app updates Helm Desktop via installDesktop and never modifies inside the bundle directly", async () => {
    const dmgAsset = {
      name: "Helm_0.1.127_aarch64.dmg",
      url: "https://github.com/sudhanshug16/helm/releases/download/v0.1.127/Helm_0.1.127_aarch64.dmg",
    };
    const fakeRelease: Release = {
      repo: REPO,
      version: "0.1.127",
      tag: "v0.1.127",
      url: "https://github.com/sudhanshug16/helm/releases/tag/v0.1.127",
      stable: true,
      assets: new Map([[dmgAsset.name, dmgAsset]]),
    };

    const calls: string[] = [];
    const fakeReleases = {
      release: async () => fakeRelease,
      checksums: async () => new Map([[dmgAsset.name, "a".repeat(64)]]),
    } as unknown as ReleaseClient;

    const fakeInstaller = {
      platform: "darwin-arm64",
      bundledDesktopApp: () => "/Applications/Helm.app",
      desktop: async () => ({ path: "/Applications/Helm.app", version: "0.1.126", kind: "app" as const }),
      desktopAsset: () => dmgAsset,
      installDesktop: async (_r: Release, asset: { name: string }, _s: ReadonlyMap<string, string>, desktop: { path: string }, _p: unknown, opts?: { force?: boolean }) => {
        calls.push(`installDesktop:${asset.name}:${desktop.path}:force=${!!opts?.force}`);
      },
      installDaemon: async () => {
        calls.push("installDaemon:FORBIDDEN");
        return async () => {};
      },
    } as unknown as UpdateInstaller;

    const out: string[] = [];
    const err: string[] = [];
    const code = await runUpdateCli([], {
      currentVersion: "0.1.126",
      env: {},
      releases: fakeReleases,
      installer: fakeInstaller,
      probeLocalDaemon: async () => ({ version: "0.1.126", port: 4399 }),
      stdout: (l) => out.push(l),
      stderr: (l) => err.push(l),
    });

    expect(code).toBe(0);
    expect(err).toEqual([]);
    expect(calls).toEqual(["installDesktop:Helm_0.1.127_aarch64.dmg:/Applications/Helm.app:force=false"]);
    expect(out.join("\n")).toContain("macOS code signing stays intact");
    expect(out.join("\n")).toContain("Updated Helm Desktop (and bundled helm CLI) v0.1.126 -> v0.1.127");
    expect(out.join("\n")).toContain("local helmd v0.1.126 is still running on 127.0.0.1:4399");

    // Non-/Applications bundle refuses cleanly without touching bundle internals.
    const customErr: string[] = [];
    const customInstaller = {
      ...fakeInstaller,
      bundledDesktopApp: () => "/Users/me/Applications/Helm.app",
      desktop: async () => ({ path: "/Applications/Helm.app", version: "0.1.126", kind: "app" as const }),
    } as unknown as UpdateInstaller;
    const customCode = await runUpdateCli([], {
      currentVersion: "0.1.126",
      env: {},
      releases: fakeReleases,
      installer: customInstaller,
      stdout: () => {},
      stderr: (l) => customErr.push(l),
    });
    expect(customCode).toBe(1);
    expect(customErr.join("\n")).toContain("bundled inside /Users/me/Applications/Helm.app");
    expect(customErr.join("\n")).toContain("code signing stays intact");
  });

  test("Windows CLI update queues post-exit replacement without Start-Process relaunch or process.exit", async () => {
    const root = await makeTempDir();
    const targetExe = join(root, "helmd.exe");
    await writeFile(targetExe, "old-win-exe");

    const release: Release = {
      repo: REPO,
      version: "0.1.127",
      tag: "v0.1.127",
      url: "https://github.com/sudhanshug16/helm/releases/tag/v0.1.127",
      stable: true,
      assets: new Map([
        ["helmd-0.1.127-windows-x64.exe", { name: "helmd-0.1.127-windows-x64.exe", url: "https://github.com/sudhanshug16/helm/releases/download/v0.1.127/helmd-0.1.127-windows-x64.exe" }],
      ]),
    };

    const spawned: Array<{ cmd: string; args: string[] }> = [];
    let exited = false;
    const fakeReleases = {
      downloadVerified: async (_r: Release, _a: unknown, _s: unknown, dest: string) => {
        await writeFile(dest, "MZ-new-win-exe");
      },
    } as unknown as ReleaseClient;
    const installer = new UpdateInstaller(fakeReleases, {
      platform: "win32",
      arch: "x64",
      home: root,
      execPath: targetExe,
      env: { SystemRoot: "C:\\Windows" },
      run: async () => JSON.stringify({
        curSigned: true,
        curStatus: "Valid",
        curSubject: "CN=Helm",
        nextSigned: true,
        nextStatus: "Valid",
        nextSubject: "CN=Helm",
      }),
      detached: async (cmd, args) => {
        spawned.push({ cmd, args });
      },
      exit: () => {
        exited = true;
      },
    });

    const finish = await installer.installDaemon(
      release,
      release.assets.get("helmd-0.1.127-windows-x64.exe")!,
      new Map(),
      () => {},
      { relaunch: false },
    );
    await finish();

    expect(exited).toBe(false);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.cmd).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    const encodedIdx = spawned[0]!.args.indexOf("-EncodedCommand");
    expect(encodedIdx).toBeGreaterThan(-1);
    const decodedScript = Buffer.from(spawned[0]!.args[encodedIdx + 1]!, "base64").toString("utf16le");
    expect(decodedScript).toContain("[System.IO.File]::Replace");
    expect(decodedScript).not.toContain("Start-Process");
  });

  test("running from source prints an actionable guidance error", async () => {
    const root = await makeTempDir();
    const bunBin = join(root, "bun");
    await writeFile(bunBin, "bun");

    const fetchMock = makeFakeReleaseFetch({
      tag: "v0.1.127",
      assets: { "helmd-0.1.127-linux-x64.tar.gz": Buffer.from("unused") },
    });

    const err: string[] = [];
    const code = await runUpdateCli([], {
      currentVersion: "0.1.126",
      env: {},
      fetch: fetchMock,
      installerHooks: { platform: "linux", arch: "x64", home: root, execPath: bunBin },
      stdout: () => {},
      stderr: (l) => err.push(l),
    });

    expect(code).toBe(1);
    expect(err.join("\n")).toContain("running from a source checkout");
    expect(err.join("\n")).toContain("install.sh --cli-only");
  });
});
