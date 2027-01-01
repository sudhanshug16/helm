import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dataDir, readConfig, readOwnerToken, writeConfig } from "../../electron/pods";
import { Sidecar, bundledCandidates, fallbackCandidates, firstExecutable, isHelmHealthResponse, probeLocalHealthState, sidecarEnv, sidecarPath } from "../../electron/sidecar";
import { childEnv } from "../../../../packages/daemon/src/util/child-path";
import { assetNames, checksumFor, githubReleasePath, installation, verifyMacSignature, type RunChild } from "../../electron/updater";
import { hostTarget, resolveTarget, sidecarPlan } from "../../scripts/prepare-sidecar";

const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "helm-electron-test-"));
  temps.push(dir);
  return dir;
};
afterEach(() => { for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true }); });

/* ------------------------------------------------------------------------ */
/* pods.json                                                                 */
/* ------------------------------------------------------------------------ */

describe("electron/pods", () => {
  test("merges mesh-peers.json and the mesh token into pods.json", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "pods.json"), JSON.stringify({ version: 1, note: "kept",
      pods: [{ name: "", baseUrl: "http://100.1.1.1:4242/", token: "own" }] }));
    writeFileSync(join(dir, "mesh-peers.json"), JSON.stringify({ peers: [
      { url: "http://100.1.1.1:4242", podId: "pod_a", podName: "Studio" },
      { url: "http://100.2.2.2:4242/", podId: "pod_b", podName: "Laptop" },
      { url: "ftp://nope", podId: "pod_c" },
    ] }));
    writeFileSync(join(dir, "credentials.json"), JSON.stringify({ meshToken: "mesh-123", ownerToken: "owner-456" }));
    const config = readConfig(dir) as { note: string; meshToken: string; pods: Record<string, unknown>[] };
    expect(config.note).toBe("kept");
    expect(config.meshToken).toBe("mesh-123");
    expect(config.pods).toEqual([
      { name: "Studio", baseUrl: "http://100.1.1.1:4242/", token: "own", podId: "pod_a" },
      { podId: "pod_b", name: "Laptop", baseUrl: "http://100.2.2.2:4242" },
    ]);
    expect(readOwnerToken(dir)).toBe("owner-456");
  });

  test("missing / corrupt files read as the empty default", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "pods.json"), "{nope");
    expect(readConfig(dir)).toEqual({ version: 1, pods: [] });
    expect(readOwnerToken(dir)).toBeUndefined();
  });

  test("writes atomically with 0600 permissions and rejects invalid configs", () => {
    const dir = join(tempDir(), "nested", ".helm");
    writeConfig(dir, JSON.stringify({ version: 1, mode: "auto", pods: [{ name: "A", baseUrl: "http://a:4242" }] }));
    const path = join(dir, "pods.json");
    expect(JSON.parse(readFileSync(path, "utf8")).pods[0].name).toBe("A");
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(() => writeConfig(dir, "{\"pods\":3}")).toThrow("expected an object with a pods array");
    expect(() => writeConfig(dir, "not json")).toThrow("Invalid pod config");
  });

  test("HELM_DATA_DIR wins over ~/.helm", () => {
    expect(dataDir({ HELM_DATA_DIR: "/data/helm", HOME: "/home/x" })).toBe("/data/helm");
    expect(dataDir({ HOME: "/home/x" })).toBe(join("/home/x", ".helm"));
    expect(dataDir({})).toBeUndefined();
  });
});

/* ------------------------------------------------------------------------ */
/* helmd sidecar                                                             */
/* ------------------------------------------------------------------------ */

describe("electron/sidecar", () => {
  test("recognizes a helmd /health response", () => {
    expect(isHelmHealthResponse(200, JSON.stringify({ ok: true, service: "helmd", podId: "pod_1" }))).toBe(true);
    expect(isHelmHealthResponse(503, JSON.stringify({ service: "helmd" }))).toBe(false);
    expect(isHelmHealthResponse(200, JSON.stringify({ service: "other" }))).toBe(false);
    expect(isHelmHealthResponse(200, "<html>")).toBe(false);
  });

  test("probes a live helmd and fails fast when nothing listens", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ ok: true, service: "helmd" }) });
    try {
      expect(await probeLocalHealthState(server.port!)).toBe("healthy");
    } finally {
      server.stop(true);
    }
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => Response.json({ service: "nginx" }) });
    const port = other.port!;
    try {
      expect(await probeLocalHealthState(port)).toBe("other_service");
    } finally {
      other.stop(true);
    }
    expect(await probeLocalHealthState(port, 300)).toBe("stopped");
  });

  test("resolves the bundled binary, then ~/.local/bin, then PATH", () => {
    const resources = tempDir();
    const home = tempDir();
    const pathDir = tempDir();
    const exec = (path: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, "#!/bin/sh\nexit 0\n"); chmodSync(path, 0o755); };
    expect(firstExecutable(bundledCandidates(resources, undefined, "helmd"))).toBeUndefined();
    exec(join(pathDir, "helmd"));
    const fallbacks = fallbackCandidates(home, pathDir, "helmd");
    expect(firstExecutable(fallbacks)).toBe(join(pathDir, "helmd"));
    exec(join(home, ".local", "bin", "helmd"));
    expect(firstExecutable(fallbacks)).toBe(join(home, ".local", "bin", "helmd"));
    exec(join(resources, "bin", "helmd"));
    expect(firstExecutable(bundledCandidates(resources, "/nowhere", "helmd"))).toBe(join(resources, "bin", "helmd"));
    writeFileSync(join(pathDir, "plain"), "data");
    expect(firstExecutable([join(pathDir, "plain")])).toBeUndefined();
  });

  test("enriches a Finder/Dock-stripped PATH for helmd with Homebrew and user tool dirs", () => {
    const path = sidecarPath("/usr/bin:/bin:/usr/sbin:/sbin", "/Users/t").split(":");
    expect(path.slice(0, 4)).toEqual(["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
    for (const dir of ["/opt/homebrew/bin", "/opt/homebrew/sbin", "/usr/local/bin", "/Users/t/.local/bin", "/Users/t/.bun/bin", "/Users/t/.volta/bin", "/Users/t/.mise/shims", "/Users/t/.asdf/shims"]) {
      expect(path).toContain(dir);
    }
    expect(new Set(path).size).toBe(path.length);
    expect(sidecarPath("/opt/homebrew/bin:/custom", undefined).split(":").slice(0, 2)).toEqual(["/opt/homebrew/bin", "/custom"]);
    expect(sidecarPath(undefined, undefined).split(":")).not.toContain("");
    expect(sidecarEnv(4242, { PATH: "/usr/bin", HOME: "/Users/t" })).toMatchObject({ HELM_PORT: "4242", HELM_HOST: "auto", PATH: expect.stringContaining("/opt/homebrew/bin") });
  });

  test("a program started by Helm.app from the Dock finds its own folder's tools before the system's", () => {
    const home = "/Users/test-nonexistent";
    const system = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
    const dock = sidecarPath(system.join(":"), home);
    const rest = (own: string) => dock.split(":").filter((dir) => dir !== own);
    for (const own of ["/opt/homebrew/bin", "/usr/local/bin", `${home}/.bun/bin`, `${home}/.local/bin`]) {
      expect(childEnv({ PATH: dock, HOME: home }, `${own}/npx`, "darwin").PATH!.split(":")).toEqual([own, ...rest(own)]);
    }
    // Opened from a terminal, helmd has the terminal's order, and so has the program. A system program moves nothing.
    const terminal = sidecarPath([`${home}/.bun/bin`, "/opt/homebrew/bin", ...system].join(":"), home);
    for (const command of ["/opt/homebrew/bin/npx", "/usr/bin/git", "/bin/sh"]) expect(childEnv({ PATH: terminal, HOME: home }, command, "darwin").PATH).toBe(terminal);
  });

  test("reuses an external helmd and never stops it", async () => {
    const signals: number[] = [];
    const sidecar = new Sidecar({ port: 1, probeState: async () => "healthy", findBinary: () => "/opt/helmd", kill: (pid) => { signals.push(pid); } });
    expect(await sidecar.ensure()).toMatchObject({ running: true, managed: false, bundled: true, url: "http://127.0.0.1:1" });
    expect(sidecar.owns).toBe(false);
    await sidecar.shutdownManaged();
    expect(signals).toEqual([]);
  });

  test("reports a missing binary instead of spawning", async () => {
    const sidecar = new Sidecar({ port: 1, probeState: async () => "stopped", findBinary: () => undefined });
    expect(await sidecar.ensure()).toEqual({ bundled: false, running: false, managed: false, url: "http://127.0.0.1:1", error: "Bundled helmd binary not found." });
  });

  test("starts the managed child, waits for health, and stops only it", async () => {
    const dir = tempDir();
    const binary = join(dir, "helmd");
    writeFileSync(binary, "#!/bin/sh\nexec sleep 30\n");
    chmodSync(binary, 0o755);
    let healthy = false;
    const previous = process.env.HELM_DATA_DIR;
    process.env.HELM_DATA_DIR = dir;
    try {
      const sidecar = new Sidecar({ port: 1, findBinary: () => binary, probeState: async () => (healthy ? "healthy" : "stopped"), startTimeoutMs: 2000 });
      setTimeout(() => { healthy = true; }, 150);
      const started = await sidecar.ensure();
      expect(started).toMatchObject({ running: true, managed: true, binaryPath: binary });
      expect(typeof started.pid).toBe("number");
      expect(sidecar.owns).toBe(true);
      await sidecar.shutdownManaged();
      expect(sidecar.owns).toBe(false);
      expect(() => process.kill(started.pid!, 0)).toThrow();
    } finally {
      if (previous === undefined) delete process.env.HELM_DATA_DIR; else process.env.HELM_DATA_DIR = previous;
    }
  });
});

/* ------------------------------------------------------------------------ */
/* Updater + packaging                                                       */
/* ------------------------------------------------------------------------ */

describe("electron/updater", () => {
  test("installer names match release-client's desktop asset suffixes", () => {
    expect(assetNames("1.2.3", "darwin", "arm64")).toEqual(["Helm_1.2.3_aarch64.dmg"]);
    expect(assetNames("1.2.3", "linux", "x64")).toEqual(["Helm_1.2.3_amd64.AppImage"]);
    expect(assetNames("1.2.3", "freebsd", "x64")).toEqual([]);
  });

  test("electron-builder emits exactly those artifact names", () => {
    const yml = readFileSync(join(import.meta.dir, "../../electron-builder.yml"), "utf8");
    for (const name of ["Helm_${version}_aarch64.${ext}", "Helm_${version}_amd64.${ext}"]) expect(yml).toContain(name);
  });

  test("installers ship the helmd folder without source maps", () => {
    const yml = readFileSync(join(import.meta.dir, "../../electron-builder.yml"), "utf8");
    const { extraResources } = Bun.YAML.parse(yml) as { extraResources: { from: string; filter: string[] }[] };
    expect(extraResources.find(({ from }) => from === "resources/bin")?.filter).toEqual(["**/*", "!**/*.map"]);
  });

  test("checksums: exactly one SHA-256 per asset", () => {
    const hash = "a".repeat(64);
    expect(checksumFor(`${hash}  *Helm.AppImage\r\n`, "Helm.AppImage")).toBe(hash);
    expect(() => checksumFor(`${hash}  other`, "Helm.AppImage")).toThrow("Missing");
    expect(() => checksumFor(`${hash}  Helm.AppImage\n${hash}  *Helm.AppImage`, "Helm.AppImage")).toThrow("Duplicate");
  });

  test("release URLs bind to github.com, the tag, and the asset", () => {
    expect(githubReleasePath("https://github.com/Owner/repo/releases/download/v1.2.3/SHA256SUMS.txt", "SHA256SUMS.txt", "1.2.3")).toEqual(["owner", "repo"]);
    expect(() => githubReleasePath("https://github.com.example/o/r/releases/download/v1.2.3/SHA256SUMS.txt", "SHA256SUMS.txt", "1.2.3")).toThrow();
    expect(() => githubReleasePath("https://github.com/o/r/releases/download/v1.2.2/SHA256SUMS.txt", "SHA256SUMS.txt", "1.2.3")).toThrow();
    expect(() => githubReleasePath("http://github.com/o/r/releases/download/v1.2.3/SHA256SUMS.txt", "SHA256SUMS.txt", "1.2.3")).toThrow();
  });

  test("dev builds never self-update; an AppImage install can", () => {
    expect(installation({ isPackaged: false, execPath: "/x" })).toBeUndefined();
    const dir = tempDir();
    const appImage = join(dir, "Helm.AppImage");
    writeFileSync(appImage, "x");
    expect(installation({ isPackaged: true, execPath: "/tmp/.mount/helm" }, { APPIMAGE: appImage }, "linux")).toBeDefined();
    expect(installation({ isPackaged: true, execPath: "/Applications/Helm.app/Contents/MacOS/Helm" }, {}, "darwin")).toBe("/Applications/Helm.app");
    expect(installation({ isPackaged: true, execPath: "/Users/me/Downloads/Helm.app/Contents/MacOS/Helm" }, {}, "darwin")).toBeUndefined();
  });

  test("prepare:sidecar writes resources/bin/helmd for each target", () => {
    expect(sidecarPlan("linux-x64", "/app").outfile).toBe(join("/app", "resources", "bin", "helmd"));
    expect(resolveTarget("plan9-x64")).toBeUndefined();
    expect(hostTarget("darwin", "arm64")).toBe("darwin-arm64");
  });

  test("a staged Helm.app is only published when its signature verifies (unsigned dev builds pass)", async () => {
    type Result = { status: number; stderr: string };
    const fake = (results: Record<string, Result>) => {
      const calls: string[] = [];
      const child: RunChild = async (_program, args) => {
        calls.push(args.join(" "));
        return { stdout: "", ...results[args[0]!]! };
      };
      return { calls, child };
    };
    const signed = { status: 0, stderr: "Signature=adhoc" };
    const good = fake({ "-dv": signed, "--verify": { status: 0, stderr: "" } });
    await verifyMacSignature("/tmp/Helm.app", good.child);
    expect(good.calls).toEqual(["-dv /tmp/Helm.app", "--verify --deep --strict /tmp/Helm.app"]);
    const broken = fake({ "-dv": signed, "--verify": { status: 1, stderr: "a sealed resource is missing or invalid" } });
    await expect(verifyMacSignature("/tmp/Helm.app", broken.child)).rejects.toThrow("a sealed resource is missing or invalid");
    const unsigned = fake({ "-dv": { status: 1, stderr: "/tmp/Helm.app: code object is not signed at all" } });
    await verifyMacSignature("/tmp/Helm.app", unsigned.child);
    expect(unsigned.calls).toEqual(["-dv /tmp/Helm.app"]);
  });
});
