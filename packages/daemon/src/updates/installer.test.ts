import { afterEach, expect, test } from "bun:test";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledMacAppPath, ensureSiblingHelmSymlink, UpdateInstaller } from "./installer";
import { daemonAsset, type Release, type ReleaseClient } from "./release-client";

const VERSION = "0.2.0";
const TAG = `v${VERSION}`;
const DAEMON = `helmd-${VERSION}-darwin-arm64.tar.gz`;
const release: Release = {
  repo: "sudhanshug16/helm", version: VERSION, tag: TAG, url: `https://github.com/sudhanshug16/helm/releases/tag/${TAG}`, stable: true,
  assets: new Map([[DAEMON, { name: DAEMON, url: `https://github.com/sudhanshug16/helm/releases/download/${TAG}/${DAEMON}` }]]),
};
const temp: string[] = [];
afterEach(async () => { await Promise.all(temp.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

test("bundledMacAppPath only reports the enclosing .app bundle on macOS", () => {
  expect(bundledMacAppPath("/Applications/Helm.app/Contents/Resources/bin/helmd", "darwin")).toBe("/Applications/Helm.app");
  expect(bundledMacAppPath("/Users/me/Applications/Helm.APP/Contents/MacOS/Helm", "darwin")).toBe("/Users/me/Applications/Helm.APP");
  expect(bundledMacAppPath("/Applications/Helm.app/Contents/Frameworks/Helm Helper.app/Contents/MacOS/x", "darwin")).toBe("/Applications/Helm.app");
  expect(bundledMacAppPath("/Users/me/.local/bin/helmd", "darwin")).toBeUndefined();
  expect(bundledMacAppPath("/Applications/Helm.app", "darwin")).toBeUndefined();
  expect(bundledMacAppPath("/Applications/Helm.app/Contents/Resources/bin/helmd", "linux")).toBeUndefined();
  expect(bundledMacAppPath("/Applications/Helm.app/Contents/Resources/bin/helmd", "win32")).toBeUndefined();
});

async function bundled(plistVersion: string) {
  const root = await mkdtemp(join(tmpdir(), "helm-installer-test-"));
  temp.push(root);
  const app = join(root, "Helm.app");
  const bin = join(app, "Contents/Resources/bin");
  await mkdir(bin, { recursive: true });
  const helmd = join(bin, "helmd");
  await writeFile(helmd, "signed helmd");
  const calls: string[][] = [];
  let downloads = 0;
  const releases = { downloadVerified: async () => { downloads++; } } as unknown as ReleaseClient;
  const installer = new UpdateInstaller(releases, {
    platform: "darwin", arch: "arm64", home: root, execPath: helmd,
    run: async (command, args) => {
      calls.push([command, ...args]);
      if (command.endsWith("PlistBuddy")) {
        expect(args.at(-1)).toBe(join(app, "Contents/Info.plist"));
        return plistVersion;
      }
      return "";
    },
    detached: async (command, args) => { calls.push(["detached", command, ...args]); },
  });
  return { app, bin, helmd, installer, calls, downloads: () => downloads };
}

test("a helmd inside Helm.app restarts into the bundled binary once the app is current", async () => {
  const { app, bin, helmd, installer, calls, downloads } = await bundled(VERSION);
  expect(installer.bundledDesktopApp()).toBe(app);
  const progress: string[] = [];
  const restart = await installer.installDaemon(release, daemonAsset(release, installer.platform)!, new Map(), (_phase, detail) => progress.push(detail));
  expect(restart).toBeFunction();
  expect(downloads()).toBe(0);
  expect(progress).toEqual([`Using helmd bundled with Helm ${TAG}`]);
  expect(await readFile(helmd, "utf8")).toBe("signed helmd");
  expect(await readdir(bin)).toEqual(["helmd"]);
  let exited = false;
  const restarting = new UpdateInstaller({} as ReleaseClient, {
    platform: "darwin", arch: "arm64", home: join(app, ".."), execPath: helmd, env: {},
    run: async (command) => command.endsWith("PlistBuddy") ? "0.3.0" : "",
    detached: async (command, args) => { calls.push(["detached", command, ...args]); },
    exit: () => { exited = true; },
  });
  await (await restarting.installDaemon(release, daemonAsset(release, "darwin-arm64")!, new Map(), () => {}))();
  expect(calls.at(-1)?.slice(0, 2)).toEqual(["detached", helmd]);
  expect(exited).toBe(true);
});

test("helmd knows that it comes back before the system stops it", async () => {
  const { app, helmd } = await bundled(VERSION);
  const calls: string[] = [];
  const installer = new UpdateInstaller({} as ReleaseClient, {
    platform: "darwin", arch: "arm64", home: join(app, ".."), execPath: helmd, env: { LAUNCH_JOB_NAME: "com.helm.helmd" },
    run: async (command) => command.endsWith("PlistBuddy") ? VERSION : "running",
    restarting: () => calls.push("restarting"),
    detached: async (_command, args) => { calls.push(args.at(-1)!); },
  });
  await (await installer.installDaemon(release, daemonAsset(release, "darwin-arm64")!, new Map(), () => {}))();
  expect(calls).toEqual(["restarting", `gui/${process.getuid?.()}/com.helm.helmd`]);
});

test("a helmd inside an outdated Helm.app refuses to update and leaves the bundle untouched", async () => {
  const { bin, helmd, installer, downloads } = await bundled("0.1.9");
  await expect(installer.installDaemon(release, daemonAsset(release, installer.platform)!, new Map(), () => {}))
    .rejects.toThrow("helmd is bundled inside Helm.app; update Helm Desktop so macOS code signing stays intact.");
  expect(downloads()).toBe(0);
  expect(await readFile(helmd, "utf8")).toBe("signed helmd");
  expect(await readdir(bin)).toEqual(["helmd"]);
});

test("an unreadable Helm.app version is treated as outdated", async () => {
  const { helmd, installer } = await bundled("");
  await expect(installer.installDaemon(release, daemonAsset(release, installer.platform)!, new Map(), () => {})).rejects.toThrow("helmd is bundled inside Helm.app");
  expect(await readFile(helmd, "utf8")).toBe("signed helmd");
});

/** What a test needs of an app in place. */
async function appAt(path: string) {
  await mkdir(join(path, "Contents"), { recursive: true });
  await writeFile(join(path, "Contents/Info.plist"), "<dict/>");
}

test("the Mac app installer only removes the quarantine attribute", async () => {
  const root = await mkdtemp(join(tmpdir(), "helm-installer-test-"));
  temp.push(root);
  const target = join(root, "Helm.app");
  await appAt(target);
  const calls: string[][] = [];
  const releases = { downloadVerified: async () => {} } as unknown as ReleaseClient;
  const installer = new UpdateInstaller(releases, {
    platform: "darwin", arch: "arm64", home: root,
    run: async (command, args) => {
      calls.push([command, ...args]);
      if (command === "/usr/bin/xattr") throw new Error("No such xattr: com.apple.quarantine");
      // Stop before the macOS-only atomic swap; everything up to it ran through the hooks.
      if (command === "/usr/bin/pgrep") throw new Error("stop here");
      if (command === "/usr/bin/ditto") await appAt(args[1]!);
      if (command.endsWith("PlistBuddy")) {
        if (args[2] === join(target, "Contents/Info.plist")) return "0.1.0";
        return args[1]!.includes("LSMinimumSystemVersion") ? "15.0" : VERSION;
      }
      if (command === "/usr/bin/sw_vers") return "15.4";
      return command === "/bin/sh" ? "TeamIdentifier=ABCDE12345\n" : "";
    },
  });
  const asset = { name: `Helm_${VERSION}_aarch64.dmg`, url: "https://example.invalid/Helm.dmg" };
  // On Linux the swap itself (libSystem renamex_np) is unavailable, so the install fails after the xattr step.
  await installer.installDesktop(release, asset, new Map(), { path: target, version: "0.1.0", kind: "app" }, () => {}).catch(() => {});
  const xattr = calls.filter(([command]) => command === "/usr/bin/xattr");
  expect(xattr).toEqual([["/usr/bin/xattr", "-dr", "com.apple.quarantine", join(root, ".Helm.app.helm-update", "Helm.app")]]);
  expect(calls.some(([command]) => command === "/usr/bin/pgrep")).toBe(true);
});

test("the Mac app installer verifies version, minimum macOS, and developer signature before swapping", async () => {
  /** What went wrong, and whether it got as far as the swap. */
  const install = async ({ version = VERSION, minOs = "15.0", hostOs = "15.4", team = "ABCDE12345", signature = true } = {}) => {
    const root = await mkdtemp(join(tmpdir(), "helm-installer-test-"));
    temp.push(root);
    const target = join(root, "Helm.app"), calls: string[][] = [];
    await appAt(target);
    const installer = new UpdateInstaller({ downloadVerified: async () => {} } as unknown as ReleaseClient, {
      platform: "darwin", arch: "arm64", home: root,
      run: async (command, args) => {
        calls.push([command, ...args]);
        if (command === "/usr/bin/ditto") await appAt(args[1]!);
        if (command === "/usr/bin/codesign" && !signature) throw new Error("failed to satisfy specified code requirement");
        if (command === "/usr/bin/xattr") throw new Error("it goes in");
        if (command === "/usr/bin/pgrep") return "";
        if (command.endsWith("PlistBuddy")) {
          if (args[2] === join(target, "Contents/Info.plist")) return "0.1.0";
          return args[1]!.includes("LSMinimumSystemVersion") ? minOs : version;
        }
        if (command === "/usr/bin/sw_vers") return hostOs;
        return command === "/bin/sh" ? `Identifier=dev.helm.desktop\nTeamIdentifier=${team}\n` : "";
      },
    });
    const asset = { name: "Helm.dmg", url: "https://example.invalid/Helm.dmg" };
    const error: string = await installer.installDesktop(release, asset, new Map(), { path: target, version: "0.1.0", kind: "app" }, () => {}).then(() => "", (e: Error) => e.message);
    return { error, goesIn: calls.some(([command]) => command === "/usr/bin/xattr"), asked: calls.find(([command, first]) => command === "/usr/bin/codesign" && first === "--verify")?.[4], left: await readdir(root) };
  };
  const right = await install();
  expect(right.goesIn).toBe(true);
  expect(right.asked).toBe('-R=identifier "dev.helm.desktop" and anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"');
  for (const [wrong, why] of [
    [{ hostOs: "14.7.1" }, "requires macOS 15.0 or newer (this Mac is running macOS 14.7.1)"],
    [{ version: "0.1.5" }, "has Helm 0.1.5 in it, not 0.2.0"],
    [{ team: "not set" }, "without a developer's signature"],
    [{ signature: false }, "signature of the new Helm isn't right"],
  ] as const) {
    const refused = await install(wrong);
    expect(refused).toMatchObject({ goesIn: false, left: ["Helm.app"] });
    expect(refused.error).toContain(why);
  }
});

test("the Mac app installer recovers a killed updater's lock and respects a live or recordless one", async () => {
  const install = async (leave: (lock: string) => Promise<void>) => {
    const root = await mkdtemp(join(tmpdir(), "helm-installer-test-"));
    temp.push(root);
    const lock = join(root, ".Helm.app.helm-update");
    await mkdir(lock);
    await leave(lock);
    const calls: string[] = [];
    const installer = new UpdateInstaller({ downloadVerified: async () => {} } as unknown as ReleaseClient, {
      platform: "darwin", arch: "arm64", home: root,
      run: async (command, args) => {
        calls.push([command.split("/").at(-1), args[0]].join(" "));
        if (command.endsWith("ditto")) throw new Error("stop before the swap");
        return command.endsWith("sysctl") ? "boot-now" : command.endsWith("ps") ? "/sbin/launchd" : "";
      },
    });
    const asset = { name: `Helm_${VERSION}_aarch64.dmg`, url: "https://example.invalid/Helm.dmg" };
    const error = await installer.installDesktop(release, asset, new Map(), { path: join(root, "Helm.app"), kind: "app" }, () => {}).catch((e: Error) => e.message);
    return { error, detached: calls.at(-1) === "hdiutil detach", left: await readdir(root) };
  };
  const owner = (pid: number) => (lock: string) => symlink(JSON.stringify({ token: "t", pid, host: "", boot: "boot-now" }), join(lock, "owner"));
  const [stale, live, recordless] = await Promise.all([install(owner(Bun.spawnSync(["true"]).pid)), install(owner(process.pid)), install(async () => {})]);
  expect(stale).toEqual({ error: "stop before the swap", detached: true, left: [] });
  for (const kept of [live, recordless]) {
    expect(kept).toMatchObject({ detached: true, left: [".Helm.app.helm-update"] });
    expect(kept.error).toContain("EEXIST");
  }
}, 15_000);

test("ensureSiblingHelmSymlink creates helm -> helmd beside standalone helmd and never clobbers foreign helm", async () => {
  const root = await mkdtemp(join(tmpdir(), "helm-sibling-link-"));
  temp.push(root);
  const helmd = join(root, "helmd");
  await writeFile(helmd, "compiled helmd");

  expect(await ensureSiblingHelmSymlink(helmd, "linux")).toBe(true);
  expect((await lstat(join(root, "helm"))).isSymbolicLink()).toBe(true);
  expect(await readlink(join(root, "helm"))).toBe("helmd");

  // Windows returns false without touching anything.
  expect(await ensureSiblingHelmSymlink(helmd, "win32")).toBe(false);

  // Foreign `helm` regular file is never overwritten.
  await rm(join(root, "helm"));
  await writeFile(join(root, "helm"), "kubernetes helm");
  expect(await ensureSiblingHelmSymlink(helmd, "darwin")).toBe(false);
  expect((await lstat(join(root, "helm"))).isSymbolicLink()).toBe(false);
  expect(await readFile(join(root, "helm"), "utf8")).toBe("kubernetes helm");
});

test("Windows daemon installer rejects unsigned or mismatched-publisher replacement of a signed helmd, uses System32 PowerShell, re-checks SHA-256, and respects the update lock", async () => {
  const root = await mkdtemp(join(tmpdir(), "helm-win-daemon-test-"));
  temp.push(root);
  const target = join(root, "helmd.exe");
  await writeFile(target, "MZold-helmd");
  const winRelease: Release = {
    repo: "sudhanshug16/helm", version: VERSION, tag: TAG,
    url: `https://github.com/sudhanshug16/helm/releases/tag/${TAG}`, stable: true,
    assets: new Map([["helmd.exe", { name: "helmd.exe", url: `https://github.com/sudhanshug16/helm/releases/download/${TAG}/helmd.exe` }]]),
  };
  const asset = winRelease.assets.get("helmd.exe")!;
  const fakeDownload = {
    downloadVerified: async (_r: Release, _a: unknown, _s: ReadonlyMap<string, string>, path: string) => {
      await writeFile(path, "MZnew-helmd-payload");
    },
  } as unknown as ReleaseClient;

  // 1. Unsigned replacement of signed helmd is rejected.
  const rejectUnsigned = new UpdateInstaller(fakeDownload, {
    platform: "win32", arch: "x64", home: root, execPath: target, env: { SystemRoot: "C:\\Windows" },
    run: async (cmd) => {
      expect(cmd).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
      return JSON.stringify({ curSigned: true, curStatus: "Valid", curSubject: "CN=Helm", nextSigned: false, nextStatus: "NotSigned", nextSubject: "" });
    },
  });
  await expect(rejectUnsigned.installDaemon(winRelease, asset, new Map(), () => {})).rejects.toThrow("unsigned and cannot replace a signed helmd");

  // 2. Different publisher replacing signed helmd is rejected.
  const rejectOtherPub = new UpdateInstaller(fakeDownload, {
    platform: "win32", arch: "x64", home: root, execPath: target, env: { SystemRoot: "C:\\Windows" },
    run: async () => JSON.stringify({ curSigned: true, curStatus: "Valid", curSubject: "CN=Helm", nextSigned: true, nextStatus: "Valid", nextSubject: "CN=Evil" }),
  });
  await expect(rejectOtherPub.installDaemon(winRelease, asset, new Map(), () => {})).rejects.toThrow("different publisher");

  // 3. Valid same-publisher replacement succeeds, invokes System32 PowerShell, and re-verifies SHA-256 before File.Replace.
  const spawned: { cmd: string; script: string }[] = [];
  const allowSigned = new UpdateInstaller(fakeDownload, {
    platform: "win32", arch: "x64", home: root, execPath: target, env: { SystemRoot: "C:\\Windows" },
    run: async () => JSON.stringify({ curSigned: true, curStatus: "Valid", curSubject: "CN=Helm", nextSigned: true, nextStatus: "Valid", nextSubject: "CN=Helm" }),
    detached: async (cmd, args) => {
      const idx = args.indexOf("-EncodedCommand");
      const script = idx >= 0 ? Buffer.from(args[idx + 1]!, "base64").toString("utf16le") : "";
      spawned.push({ cmd, script });
    },
  });
  const restart = await allowSigned.installDaemon(winRelease, asset, new Map(), () => {}, { relaunch: false });
  await restart();
  expect(spawned).toHaveLength(1);
  expect(spawned[0]!.cmd).toBe("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
  expect(spawned[0]!.script).toContain("Get-FileHash");
  expect(spawned[0]!.script).toContain("[System.IO.File]::Replace");

  // 4. Held lock from a live PID prevents a second concurrent Windows daemon update.
  const lockDir = join(root, ".helmd.exe.helm-update");
  await mkdir(join(lockDir, "owner.claim"), { recursive: true });
  await writeFile(join(lockDir, "owner"), JSON.stringify({ token: "live", pid: process.pid, host: "", boot: "" }));
  await expect(allowSigned.installDaemon(winRelease, asset, new Map(), () => {})).rejects.toThrow("Another update is already in progress");
  await rm(lockDir, { recursive: true, force: true });
}, 15_000);
