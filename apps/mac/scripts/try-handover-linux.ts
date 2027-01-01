/**
 * Plays the v0.2.25 Electron -> Blood Linux handover for BOTH AppImage and .deb:
 *
 *   bun apps/mac/scripts/try-handover-linux.ts <AppImage> <deb> <new-version>
 *
 * 1. AppImage handover: sets up a v0.2.25 Electron install (`~/.local/bin/Helm.AppImage`,
 *    `~/.helm/desktop-version`, `~/.config/@helm/desktop/{ardia,telemetry}.json`), runs the
 *    exact update swap (SHA256SUMS + shared lock + atomic rename + desktop-version update)
 *    with the built Blood AppImage, starts the new AppImage (`--appimage-extract` + `AppRun`),
 *    and verifies it preserves Electron's saved data, starts bundled helmd, and answers on D-Bus.
 * 2. .deb handover (when running as root with dpkg): installs a v0.2.25 Electron-shaped
 *    `Package: helm` .deb (`/opt/Helm/helm`, `/usr/bin/helm`, `/usr/share/applications/Helm.desktop`),
 *    upgrades in place with `dpkg -i <deb>`, verifies `/opt/Helm` is replaced cleanly, starts
 *    `/usr/bin/helm` on a private D-Bus, and verifies the menu shows apt-managed updates.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

const appImagePath = process.argv[2] ? resolve(process.argv[2]) : "";
const debPath = process.argv[3] ? resolve(process.argv[3]) : "";
const newVersion = process.argv[4] ?? "";
if (!appImagePath || !debPath || !newVersion || !existsSync(appImagePath) || !existsSync(debPath)) {
  throw new Error("Usage: bun apps/mac/scripts/try-handover-linux.ts <AppImage> <deb> <new-version>");
}

const debArch = process.arch === "arm64" ? "arm64" : "amd64";
const work = mkdtempSync(join(tmpdir(), "helm-handover-"));

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function freePort(): Promise<number> {
  return new Promise((resolvePort) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => resolvePort(p));
    });
  });
}
async function until<T>(label: string, fn: () => T | Promise<T>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await wait(100);
  }
  throw new Error(`Timed out waiting for: ${label}`);
}
function startPrivateBus(): { address: string; pid: number; stop: () => void } {
  const res = spawnSync("dbus-daemon", ["--session", "--fork", "--print-address=1", "--print-pid=1"], { encoding: "utf8" });
  if (res.status !== 0) throw new Error(`dbus-daemon failed: ${res.stderr}`);
  const lines = res.stdout.trim().split("\n");
  const pid = Number(lines[1]!.trim());
  return { address: lines[0]!.trim(), pid, stop: () => { try { process.kill(pid, "SIGTERM"); } catch { /* ignore */ } } };
}
function dbusSend(busAddr: string, args: string[]): string {
  const res = spawnSync("dbus-send", ["--session", "--print-reply", ...args], {
    env: { ...process.env, DBUS_SESSION_BUS_ADDRESS: busAddr },
    encoding: "utf8",
  });
  if (res.status !== 0) throw new Error(`dbus-send ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout;
}
function must(cmd: string, args: string[], cwd?: string): string {
  const res = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (${res.status}):\n${res.stdout}\n${res.stderr}`);
  return res.stdout;
}

const bus = startPrivateBus();
try {
  // ---------------------------------------------------------------------------
  // 1. v0.2.25 Electron AppImage -> Blood AppImage handover
  // ---------------------------------------------------------------------------
  const home = join(work, "home-appimage");
  const localBin = join(home, ".local/bin");
  const helmData = join(home, ".helm");
  const electronOwn = join(home, ".config/@helm/desktop");
  mkdirSync(localBin, { recursive: true });
  mkdirSync(helmData, { recursive: true });
  mkdirSync(electronOwn, { recursive: true });

  const target = join(localBin, "Helm.AppImage");
  writeFileSync(target, "#!/bin/sh\necho 'Electron 0.2.25'\n");
  chmodSync(target, 0o755);
  writeFileSync(join(helmData, "desktop-version"), "0.2.25\n");
  const savedArdia = JSON.stringify({ state: "turned_on", key: "electron-saved-key-0225", pluginVersion: "0.2.25" });
  writeFileSync(join(electronOwn, "ardia.json"), savedArdia);
  writeFileSync(join(electronOwn, "telemetry.json"), JSON.stringify({ enabled: false }));

  // Serve the real built Blood AppImage + SHA256SUMS.txt as an update from GitHub.
  const imgBytes = readFileSync(appImagePath);
  const imgSha = createHash("sha256").update(imgBytes).digest("hex");
  const assetName = basename(appImagePath);
  const sums = `${imgSha}  ${assetName}\n`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/SHA256SUMS.txt") return new Response(sums);
      if (p === `/${assetName}`) return new Response(imgBytes);
      return new Response("not found", { status: 404 });
    },
  });
  try {
    // Perform the exact Electron/helmd AppImage update swap: verify SHA-256, stage, rename, write desktop-version.
    const fetchedSums = await (await fetch(`http://127.0.0.1:${server.port}/SHA256SUMS.txt`)).text();
    const expected = fetchedSums.trim().split(/\s+/)[0]!;
    const downloaded = Buffer.from(await (await fetch(`http://127.0.0.1:${server.port}/${assetName}`)).arrayBuffer());
    const actual = createHash("sha256").update(downloaded).digest("hex");
    if (actual !== expected) throw new Error("SHA256 mismatch during AppImage handover");
    const lockDir = join(localBin, ".Helm.AppImage.helm-update");
    mkdirSync(lockDir);
    try {
      const staged = join(lockDir, "Helm.AppImage");
      writeFileSync(staged, downloaded, { mode: 0o755 });
      chmodSync(staged, 0o755);
      renameSync(staged, target);
      const tmpMarker = join(helmData, `.desktop-version.${process.pid}.tmp`);
      writeFileSync(tmpMarker, `${newVersion}\n`);
      renameSync(tmpMarker, join(helmData, "desktop-version"));
    } finally {
      rmSync(lockDir, { recursive: true, force: true });
    }
  } finally {
    server.stop(true);
  }

  // Extract & run the swapped ~/.local/bin/Helm.AppImage (FUSE-free container execution).
  const extractDir = join(work, "extracted");
  mkdirSync(extractDir);
  must(target, ["--appimage-extract"], extractDir);
  const appRun = join(extractDir, "squashfs-root/AppRun");
  const port1 = await freePort();
  const data1 = join(work, "data-appimage");
  mkdirSync(data1, { recursive: true });
  const env1: Record<string, string> = {
    ...process.env as Record<string, string>,
    DBUS_SESSION_BUS_ADDRESS: bus.address,
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    APPIMAGE: target,
    APPDIR: join(extractDir, "squashfs-root"),
    HELM_LOCAL_PORT: String(port1),
    HELM_DATA_DIR: data1,
  };
  const proc1 = spawn(appRun, ["--helm-quiet"], { env: env1, stdio: "ignore" });
  try {
    await until("handed-over Blood AppImage started bundled helmd", () =>
      existsSync(join(electronOwn, "logs/main.jsonl")) && readFileSync(join(electronOwn, "logs/main.jsonl"), "utf8").includes('"state":"ready"')
    );
    const layout = dbusSend(bus.address, ["--dest=dev.helm.desktop.Tray", "/MenuBar", "com.canonical.dbusmenu.GetLayout", "int32:0", "int32:-1", "array:string:"]);
    if (!layout.includes("Quit Helm")) throw new Error(`Missing Quit Helm in AppImage dbusmenu:\n${layout}`);
    // Electron's ardia.json key and telemetry.json preference must survive intact.
    if (!readFileSync(join(electronOwn, "ardia.json"), "utf8").includes("electron-saved-key-0225")) {
      throw new Error("Electron ardia.json key was lost during AppImage handover");
    }
    if (JSON.parse(readFileSync(join(electronOwn, "telemetry.json"), "utf8")).enabled !== false) {
      throw new Error("Electron telemetry.json preference was lost during AppImage handover");
    }
    if (readFileSync(join(helmData, "desktop-version"), "utf8").trim() !== newVersion) {
      throw new Error("desktop-version was not updated");
    }
  } finally {
    const exitP = new Promise<void>((r) => proc1.once("exit", () => r()));
    proc1.kill("SIGTERM");
    await Promise.race([exitP, wait(5_000)]);
  }
  console.log(`PASS handover 1/2: v0.2.25 Electron AppImage -> Blood ${newVersion} AppImage (swapped, preserved ardia.json + telemetry.json, started bundled helmd, answered on D-Bus)`);

  // ---------------------------------------------------------------------------
  // 2. v0.2.25 Electron .deb -> Blood .deb handover (dpkg -i in-place upgrade)
  // ---------------------------------------------------------------------------
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    const oldRoot = join(work, "electron-deb");
    mkdirSync(join(oldRoot, "DEBIAN"), { recursive: true });
    mkdirSync(join(oldRoot, "opt/Helm"), { recursive: true });
    mkdirSync(join(oldRoot, "usr/bin"), { recursive: true });
    mkdirSync(join(oldRoot, "usr/share/applications"), { recursive: true });
    writeFileSync(join(oldRoot, "opt/Helm/helm"), "#!/bin/sh\necho 'Electron 0.2.25 deb'\n", { mode: 0o755 });
    chmodSync(join(oldRoot, "opt/Helm/helm"), 0o755);
    must("ln", ["-s", "/opt/Helm/helm", join(oldRoot, "usr/bin/helm")]);
    writeFileSync(join(oldRoot, "usr/share/applications/Helm.desktop"), "[Desktop Entry]\nType=Application\nName=Helm\nExec=/opt/Helm/helm %U\n");
    writeFileSync(join(oldRoot, "DEBIAN/control"), [
      "Package: helm",
      "Version: 0.2.25",
      "Section: utils",
      "Priority: optional",
      `Architecture: ${debArch}`,
      "Maintainer: Helm <hello@helm.dev>",
      "Description: Helm Desktop (Electron 0.2.25 fixture)",
      "",
    ].join("\n"));
    must("chmod", ["-R", "go-w", oldRoot]);
    must("chmod", ["0755", join(oldRoot, "DEBIAN")]);
    const oldDeb = join(work, `Helm_0.2.25_${debArch}.deb`);
    must("dpkg-deb", ["--root-owner-group", "-Zgzip", "--build", oldRoot, oldDeb]);

    try {
      must("dpkg", ["-i", oldDeb]);
      const before = must("dpkg-query", ["-W", "-f=${db:Status-Status}\t${Version}", "helm"]).trim();
      if (before !== "installed\t0.2.25") throw new Error(`Expected installed 0.2.25, got: ${before}`);
      if (!existsSync("/opt/Helm/helm")) throw new Error("Fixture /opt/Helm/helm missing");

      // Upgrade in place to the real Blood .deb.
      must("dpkg", ["-i", debPath]);
      const after = must("dpkg-query", ["-W", "-f=${db:Status-Status}\t${Version}", "helm"]).trim();
      if (after !== `installed\t${newVersion}`) throw new Error(`Expected installed ${newVersion}, got: ${after}`);
      if (existsSync("/opt/Helm/helm")) throw new Error("Old Electron /opt/Helm/helm was not removed by dpkg upgrade");
      if (!lstatSync("/usr/bin/helm").isSymbolicLink() || readlinkSync("/usr/bin/helm") !== "../lib/helm/helm") {
        throw new Error("/usr/bin/helm symlink does not point to ../lib/helm/helm after upgrade");
      }
      if (!existsSync("/usr/share/applications/Helm.desktop")) throw new Error("/usr/share/applications/Helm.desktop missing after upgrade");

      // Start the upgraded /usr/bin/helm on private D-Bus and check apt-managed update message.
      const home2 = join(work, "home-deb");
      const data2 = join(work, "data-deb");
      const own2 = join(home2, ".config/@helm/desktop");
      mkdirSync(home2, { recursive: true });
      mkdirSync(data2, { recursive: true });
      const port2 = await freePort();
      const proc2 = spawn("/usr/bin/helm", ["--helm-quiet"], {
        env: {
          ...process.env as Record<string, string>,
          DBUS_SESSION_BUS_ADDRESS: bus.address,
          HOME: home2,
          XDG_CONFIG_HOME: join(home2, ".config"),
          HELM_LOCAL_PORT: String(port2),
          HELM_DATA_DIR: data2,
        },
        stdio: "ignore",
      });
      try {
        await until("upgraded .deb /usr/bin/helm started bundled helmd", () =>
          existsSync(join(own2, "logs/main.jsonl")) && readFileSync(join(own2, "logs/main.jsonl"), "utf8").includes('"state":"ready"')
        );
        const layout2 = dbusSend(bus.address, ["--dest=dev.helm.desktop.Tray", "/MenuBar", "com.canonical.dbusmenu.GetLayout", "int32:0", "int32:-1", "array:string:"]);
        if (!layout2.includes("Updates are managed by apt") && !layout2.includes("update with apt")) {
          throw new Error(`Expected apt-managed update line in .deb dbusmenu:\n${layout2}`);
        }
      } finally {
        const exitP2 = new Promise<void>((r) => proc2.once("exit", () => r()));
        proc2.kill("SIGTERM");
        await Promise.race([exitP2, wait(5_000)]);
      }
      console.log(`PASS handover 2/2: v0.2.25 Electron .deb -> Blood ${newVersion} .deb (dpkg -i replaced /opt/Helm cleanly, started bundled helmd, menu reports apt-managed updates)`);
    } finally {
      spawnSync("dpkg", ["-r", "helm"], { stdio: "ignore" });
    }
  } else {
    console.log("SKIP handover 2/2: not root (skipping dpkg -i test)");
  }
} finally {
  bus.stop();
  rmSync(work, { recursive: true, force: true });
}
