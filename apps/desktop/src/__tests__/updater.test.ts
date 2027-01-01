/** Self-update on a simulated Mac: fake child processes and temp folders only, nothing is installed. */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flakyServer } from "../../../../packages/protocol/src/__tests__/flaky-server";
import { createQuitHold, runChild, swapMacApp, verifyMacApp, type ChildResult, type RunChild, type VerifiedApp } from "../../electron/updater";

const temps: string[] = [];
const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const ok: ChildResult = { status: 0, stdout: "", stderr: "" };
const FAILED: ChildResult = { status: 1, stdout: "", stderr: "it broke" };
const CRASHED: ChildResult = { status: null, stdout: "", stderr: "" };
const TIMED_OUT: ChildResult = { status: null, stdout: "", stderr: "", error: new Error("timed out") };

type Step = "gh" | "attach" | "plist" | "ditto" | "new plist" | "xattr" | "codesign -dv" | "codesign --verify" | "detach" | "detach -force" | "sysctl" | "ps";
function stepOf(program: string, args: string[]): Step {
  if (program === "gh") return "gh";
  if (program.endsWith("hdiutil")) return args[0] === "attach" ? "attach" : args[1] === "-force" ? "detach -force" : "detach";
  if (program.endsWith("PlistBuddy")) return args[2]!.includes(".helm-update") ? "new plist" : "plist";
  if (program === "/bin/sh") return "codesign -dv";
  if (program.endsWith("codesign")) return `codesign ${args[0]}` as Step;
  if (program.endsWith("sysctl")) return "sysctl";
  return program.endsWith("ditto") ? "ditto" : program.endsWith("xattr") ? "xattr" : "ps";
}

/** What a test needs of an app. `mark`: the small one says that it is one. */
function appAt(path: string, version: string, mark = ""): void {
  mkdirSync(join(path, "Contents"), { recursive: true });
  writeFileSync(join(path, "Contents/Info.plist"), `<dict>${mark}</dict>`);
  writeFileSync(join(path, "version"), version);
}

let copies = 0;
const VERSION = "2.0.0";
const ASSET = `Helm_${VERSION}_aarch64.dmg`;
const url = (name: string) => `https://github.com/example/helm/releases/download/v${VERSION}/${name}`;

/** `on` may answer a step itself; returning nothing keeps the normal outcome. */
async function simulate(
  on: (step: Step, args: string[]) => ChildResult | void | Promise<ChildResult | void> = () => {},
  request: typeof fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch,
) {
  // `updating` is module state and stays set after a success, so every simulation gets its own module.
  const { applySelfUpdate } = await import(`../../electron/updater?copy=${++copies}`) as typeof import("../../electron/updater");
  const root = mkdtempSync(join(tmpdir(), "helm-updater-test-"));
  temps.push(root);
  const target = join(root, "Helm.app");
  appAt(target, "old");
  const lock = join(root, ".Helm.app.helm-update");
  const steps: Step[] = [];
  const events: string[] = [];
  let stage = "";
  let quitting = false;
  const quit = () => { if (hold.postpone()) return; quitting = true; events.push(`quit lock=${existsSync(lock)}`); };
  const hold = createQuitHold({ quitting: () => quitting, quit });
  globalThis.fetch = request;
  const child: RunChild = async (program, args) => {
    const step = stepOf(program, args);
    steps.push(step);
    const answer = await on(step, args);
    if (answer) return answer;
    if (step === "gh") {
      stage = args[args.indexOf("--dir") + 1]!;
      const name = args[args.indexOf("--pattern") + 1]!;
      writeFileSync(join(stage, name), name === ASSET ? "disk image" : `${createHash("sha256").update("disk image").digest("hex")}  ${ASSET}\n`);
    }
    if (step === "plist") return { ...ok, stdout: "1.0.0\n" };
    if (step === "new plist") return { ...ok, stdout: `${VERSION}\n` };
    if (step === "codesign -dv") return { ...ok, stdout: "Identifier=dev.helm.desktop\nTeamIdentifier=ABCDE12345\n" };
    if (step === "sysctl") return { ...ok, stdout: "boot-now\n" };
    if (step === "ps") return { ...ok, stdout: "/sbin/launchd\n" };
    if (step === "ditto") appAt(args[1]!, "new");
    return ok;
  };
  let waits = Promise.resolve(), asked = false;
  const apply = () => applySelfUpdate({
    version: "1.0.0", isPackaged: true, execPath: "", emit: () => {}, holdQuit: hold.hold, beforeInstall: () => { asked = true; return waits; },
    exit: () => { quitting = true; events.push("exit"); },
  }, { version: VERSION, assetName: ASSET, assetUrl: url(ASSET), sha256SumsUrl: url("SHA256SUMS.txt") }, {
    platform: "darwin", arch: "arm64", installation: () => target, child, relaunch: () => { events.push("relaunch"); },
    limits: { silenceMs: 60_000, maxMs: 60_000, retryMs: 0 },
  });
  return {
    root, target, lock, steps, events, quit, apply,
    waitFor: (busy: Promise<void>) => { waits = busy; },
    asked: () => asked,
    installed: () => readFileSync(join(target, "version"), "utf8"),
    stageGone: () => !!stage && !existsSync(stage),
  };
}

const INSTALL: Step[] = ["attach", "sysctl", "plist", "ditto", "new plist", "codesign -dv", "codesign --verify", "xattr", "detach"];

describe("macOS self-update", () => {
  test("installs in the same order as before and cleans up", async () => {
    const mac = await simulate();
    await mac.apply();
    expect(mac.installed()).toBe("new");
    expect(mac.steps).toEqual(["gh", "gh", ...INSTALL]);
    expect(mac.events).toEqual(["relaunch", "exit"]);
    expect(readdirSync(mac.root)).toEqual(["Helm.app"]);
    expect(mac.stageGone()).toBe(true);
  });

  test("a clip under way holds the install back: the app stays in place until it is saved", async () => {
    const mac = await simulate();
    let saved = () => {};
    mac.waitFor(new Promise((done) => { saved = done; }));
    const update = mac.apply();
    for (let i = 0; i < 200 && !mac.asked(); i++) await Bun.sleep(5);
    await Bun.sleep(20);
    expect([mac.installed(), mac.events, mac.steps]).toEqual(["old", [], ["gh", "gh"]]);
    saved();
    await update;
    expect(mac.installed()).toBe("new");
  });

  for (const [how, result] of [["fails", FAILED], ["crashes", CRASHED], ["times out", TIMED_OUT]] as const) {
    for (const at of ["attach", "plist", "ditto", "new plist", "codesign -dv", "codesign --verify"] as const) {
      test(`no swap when ${at} ${how}`, async () => {
        const mac = await simulate((step) => step === at ? result : undefined);
        await expect(mac.apply()).rejects.toThrow();
        expect(mac.installed()).toBe("old");
        expect(mac.events).toEqual([]);
        expect(readdirSync(mac.root)).toEqual(["Helm.app"]);
        expect(mac.stageGone()).toBe(true);
        expect(mac.steps.includes("detach")).toBe(at !== "attach");
        await expect(mac.apply()).rejects.not.toThrow("already in progress"); // A failure allows another try.
      });
    }
    test(`the install survives when xattr ${how}, as before`, async () => {
      const mac = await simulate((step) => step === "xattr" ? result : undefined);
      await mac.apply();
      expect(mac.installed()).toBe("new");
    });
    test(`detach is forced when it ${how}`, async () => {
      const mac = await simulate((step) => step === "detach" ? result : undefined);
      await mac.apply();
      expect(mac.steps.slice(-2)).toEqual(["detach", "detach -force"]);
      expect(mac.installed()).toBe("new");
    });
    test(`reports the download error when gh ${how}`, async () => {
      const mac = await simulate((step) => step === "gh" ? result : undefined);
      await expect(mac.apply()).rejects.toThrow("offline");
      expect(mac.steps).toEqual(["gh"]);
    });
  }

  /** GitHub, with a connection that breaks at 90% of the disk image. */
  const github = (image: Uint8Array) => {
    const server = flakyServer(image, [{ upTo: Math.floor(image.length * 0.9), then: "cut" }]);
    const sums = `${createHash("sha256").update(image).digest("hex")}  ${ASSET}\n`;
    const request = (async (target: string, init: RequestInit) => {
      const response = target.endsWith(ASSET) ? await server.request(init.headers as Record<string, string>, init.signal!) : new Response(sums);
      return Object.defineProperty(response, "url", { value: "https://release-assets.githubusercontent.com/x" });
    }) as unknown as typeof fetch;
    return { server, request };
  };
  const noGh = (step: Step) => step === "gh" ? FAILED : undefined;
  const IMAGE = Uint8Array.from({ length: 50_000 }, (_, i) => i % 251);

  test("a download cut at 90% continues, and the attached image is the verified one", async () => {
    const { server, request } = github(IMAGE);
    let attached: Buffer | undefined;
    const mac = await simulate((step, args) => { if (step === "attach") attached = readFileSync(args.at(-1)!); }, request);
    await mac.apply();
    expect(server.ranges).toEqual([undefined, "bytes=45000-"]);
    expect(attached!.equals(Buffer.from(IMAGE))).toBe(true);
    expect(mac.steps).toEqual(INSTALL);
    expect(mac.installed()).toBe("new");
  });

  test("a release that changes during the download installs nothing", async () => {
    for (const [file, error] of [[new Uint8Array(50_000), "failed SHA-256 verification"], [new Uint8Array(60_000), "changed during the download"]] as const) {
      const { server, request } = github(IMAGE);
      server.afterFirst = { file };
      const mac = await simulate(noGh, request);
      await expect(mac.apply()).rejects.toThrow(error);
      expect(mac.steps).not.toContain("attach");
      expect(mac.installed()).toBe("old");
      expect(readdirSync(mac.root)).toEqual(["Helm.app"]);
    }
  });

  test("only this Helm goes in: signed by the same developer, of the version that was asked for, and not the small app", async () => {
    let asked = "";
    const right = await simulate((step, args) => { if (step === "codesign --verify") asked = args.at(-2)!; });
    await right.apply();
    expect(asked).toBe('-R=identifier "dev.helm.desktop" and anchor apple generic and certificate leaf[subject.OU] = "ABCDE12345"');
    const cases: [RegExp, Parameters<typeof simulate>[0]][] = [
      [/without a developer's signature/, (step) => step === "codesign -dv" ? { ...ok, stdout: "TeamIdentifier=not set\n" } : undefined],
      [/has Helm 1\.9\.0 in it, not 2\.0\.0/, (step) => step === "new plist" ? { ...ok, stdout: "1.9.0\n" } : undefined],
      [/other Mac app/, (step, args) => { if (step !== "ditto") return; appAt(args[1]!, "new", "<key>HelmSmallApp</key><true/>"); return ok; }],
    ];
    for (const [why, on] of cases) {
      const mac = await simulate(on);
      await expect(mac.apply()).rejects.toThrow(why);
      expect(mac.installed()).toBe("old");
      expect(readdirSync(mac.root)).toEqual(["Helm.app"]);
    }
    // Somebody put the small one in meanwhile. It stays.
    const mac = await simulate();
    writeFileSync(join(mac.target, "Contents/Info.plist"), "<dict><key>HelmSmallApp</key><true/></dict>");
    await expect(mac.apply()).rejects.toThrow("other Mac app");
    expect(mac.installed()).toBe("old");
  });

  test("a wrong checksum installs nothing", async () => {
    const mac = await simulate((step, args) => {
      if (step !== "gh") return;
      const name = args[args.indexOf("--pattern") + 1]!;
      writeFileSync(join(args[args.indexOf("--dir") + 1]!, name), name === ASSET ? "tampered" : `${"a".repeat(64)}  ${ASSET}\n`);
      return ok;
    });
    await expect(mac.apply()).rejects.toThrow("failed SHA-256 verification");
    expect(mac.steps).toEqual(["gh", "gh"]);
  });

  test("a double-click starts one install", async () => {
    const mac = await simulate();
    const results = await Promise.allSettled([mac.apply(), mac.apply()]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(String((results[1] as PromiseRejectedResult).reason)).toContain("already in progress");
    expect(mac.steps.filter((step) => step === "ditto")).toHaveLength(1);
  });

  test("quitting during the download is immediate and nothing gets installed", async () => {
    const mac = await simulate((step) => { if (step === "gh" && !mac.events.length) mac.quit(); });
    await expect(mac.apply()).rejects.toThrow("quitting");
    expect(mac.events).toEqual(["quit lock=false"]);
    expect(mac.steps).toEqual(["gh", "gh"]);
    expect(mac.installed()).toBe("old");
  });

  for (const at of INSTALL) {
    test(`quitting during ${at} waits for the install, which restarts Helm`, async () => {
      const mac = await simulate((step) => { if (step === at) { mac.quit(); mac.quit(); } });
      await mac.apply();
      expect(mac.events).toEqual(["relaunch", "exit"]);
      expect(mac.installed()).toBe("new");
      expect(existsSync(mac.lock)).toBe(false);
    });
  }

  test("a quit held during a failing install happens once the lock is gone", async () => {
    const mac = await simulate((step) => { if (step === "ditto") { mac.quit(); return FAILED; } });
    await expect(mac.apply()).rejects.toThrow("ditto failed: it broke");
    expect(mac.events).toEqual(["quit lock=false"]);
    expect(mac.steps.at(-1)).toBe("detach");
  });

  test("a killed updater's lock is recovered; a live one is respected", async () => {
    const leave = (lock: string, pid: number) => {
      mkdirSync(lock);
      symlinkSync(JSON.stringify({ token: "t", pid, host: "", boot: "boot-now" }), join(lock, "owner"));
    };
    const stale = await simulate();
    leave(stale.lock, Bun.spawnSync(["true"]).pid);
    await stale.apply();
    expect(stale.installed()).toBe("new");
    expect(existsSync(stale.lock)).toBe(false);

    const live = await simulate();
    leave(live.lock, process.pid);
    await expect(live.apply()).rejects.toThrow("Another process is updating this Helm Desktop installation.");
    expect(live.installed()).toBe("old");
    expect(readdirSync(live.lock)).toEqual(["owner"]);
    expect(live.steps.at(-1)).toBe("detach");
  }, 15_000);

  test("a lock made by an earlier version during this boot is respected", async () => {
    const mac = await simulate();
    mkdirSync(mac.lock);
    await expect(mac.apply()).rejects.toThrow("Another process is updating this Helm Desktop installation.");
    expect(existsSync(mac.lock)).toBe(true);
    expect(mac.installed()).toBe("old");
  }, 15_000);
});

describe("swapMacApp", () => {
  test("puts the old app back when the new one cannot be moved in", async () => {
    const root = mkdtempSync(join(tmpdir(), "helm-updater-test-"));
    temps.push(root);
    const target = join(root, "Helm.app"), missing = join(root, "missing") as VerifiedApp;
    mkdirSync(target);
    expect(() => swapMacApp(missing, target, join(root, "previous"))).toThrow("ENOENT");
    expect(readdirSync(root)).toEqual(["Helm.app"]);
  });

  test("a signature check that is not awaited does not compile", () => {
    // @ts-expect-error a promise is not a verified app
    const forgotten = () => swapMacApp(verifyMacApp("/x", "/x", "1.0.0", async () => ok), "/x", "/x");
    // @ts-expect-error neither is an unchecked path
    const unchecked = () => swapMacApp("/x", "/x", "/x");
    expect([forgotten, unchecked]).toHaveLength(2);
  });
});

describe("runChild", () => {
  test("reports what spawnSync did, without rejecting", async () => {
    expect(await runChild("sh", ["-c", "echo out; echo err >&2; exit 3"])).toEqual({ status: 3, stdout: "out\n", stderr: "err\n" });
    expect(await runChild("sh", ["-c", "kill -9 $$"])).toMatchObject({ status: null });
    expect(await runChild("/nonexistent/program", [])).toMatchObject({ status: null, error: expect.any(Error) });
    expect(await runChild("sleep", ["20"], { timeout: 100 })).toMatchObject({ status: null, error: expect.any(Error) });
    expect(await runChild("cat", [])).toEqual(ok); // No input to wait for.
  });
});
