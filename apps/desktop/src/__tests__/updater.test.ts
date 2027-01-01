/** Self-update on Linux (AppImage): fake child processes and temp folders only, nothing is installed. */
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flakyServer } from "../../../../packages/protocol/src/__tests__/flaky-server";
import { createQuitHold, runChild, type ChildResult, type RunChild } from "../../electron/updater";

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

type Step = "gh" | "ps" | "other";
function stepOf(program: string): Step {
  if (program === "gh") return "gh";
  return program.endsWith("ps") ? "ps" : "other";
}

let copies = 0;
const VERSION = "2.0.0";
const ASSET = `Helm_${VERSION}_amd64.AppImage`;
const url = (name: string) => `https://github.com/example/helm/releases/download/v${VERSION}/${name}`;

async function simulate(
  on: (step: Step, args: string[]) => ChildResult | void | Promise<ChildResult | void> = () => {},
  request: typeof fetch = (async () => { throw new Error("offline"); }) as unknown as typeof fetch,
) {
  const { applySelfUpdate } = await import(`../../electron/updater?copy=${++copies}`) as typeof import("../../electron/updater");
  const root = mkdtempSync(join(tmpdir(), "helm-updater-test-"));
  temps.push(root);
  const target = join(root, "Helm.AppImage");
  writeFileSync(target, "old");
  const lock = join(root, ".Helm.AppImage.helm-update");
  const steps: Step[] = [];
  const events: string[] = [];
  let stage = "";
  let quitting = false;
  const quit = () => { if (hold.postpone()) return; quitting = true; events.push(`quit lock=${existsSync(lock)}`); };
  const hold = createQuitHold({ quitting: () => quitting, quit });
  globalThis.fetch = request;
  const child: RunChild = async (program, args) => {
    const step = stepOf(program);
    steps.push(step);
    const answer = await on(step, args);
    if (answer) return answer;
    if (step === "gh") {
      stage = args[args.indexOf("--dir") + 1]!;
      const name = args[args.indexOf("--pattern") + 1]!;
      writeFileSync(join(stage, name), name === ASSET ? "new appimage" : `${createHash("sha256").update("new appimage").digest("hex")}  ${ASSET}\n`);
    }
    if (step === "ps") return { ...ok, stdout: "/sbin/init\n" };
    return ok;
  };
  let waits = Promise.resolve(), asked = false;
  const apply = () => applySelfUpdate({
    version: "1.0.0", isPackaged: true, execPath: "", emit: () => {}, holdQuit: hold.hold, beforeInstall: () => { asked = true; return waits; },
    exit: () => { quitting = true; events.push("exit"); },
  }, { version: VERSION, assetName: ASSET, assetUrl: url(ASSET), sha256SumsUrl: url("SHA256SUMS.txt") }, {
    platform: "linux", arch: "x64", installation: () => target, child, relaunch: () => { events.push("relaunch"); },
    limits: { silenceMs: 60_000, maxMs: 60_000, retryMs: 0 },
  });
  return {
    root, target, lock, steps, events, quit, apply,
    waitFor: (busy: Promise<void>) => { waits = busy; },
    asked: () => asked,
    installed: () => readFileSync(target, "utf8"),
    stageGone: () => !!stage && !existsSync(stage),
  };
}

describe("Linux AppImage self-update", () => {
  test("installs the verified AppImage, relaunches, and cleans up", async () => {
    const app = await simulate();
    await app.apply();
    expect(app.installed()).toBe("new appimage");
    expect(app.steps).toEqual(["gh", "gh"]);
    expect(app.events).toEqual(["relaunch", "exit"]);
    expect(readdirSync(app.root)).toEqual(["Helm.AppImage"]);
    expect(app.stageGone()).toBe(true);
  });

  test("a clip under way holds the install back: the AppImage stays in place until it is saved", async () => {
    const app = await simulate();
    let saved = () => {};
    app.waitFor(new Promise((done) => { saved = done; }));
    const update = app.apply();
    for (let i = 0; i < 200 && !app.asked(); i++) await Bun.sleep(5);
    await Bun.sleep(20);
    expect([app.installed(), app.events, app.steps]).toEqual(["old", [], ["gh", "gh"]]);
    saved();
    await update;
    expect(app.installed()).toBe("new appimage");
  });

  for (const [how, result] of [["fails", FAILED], ["crashes", CRASHED], ["times out", TIMED_OUT]] as const) {
    test(`reports the download error when gh ${how}`, async () => {
      const app = await simulate((step) => step === "gh" ? result : undefined);
      await expect(app.apply()).rejects.toThrow("offline");
      expect(app.steps).toEqual(["gh"]);
    });
  }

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

  test("a download cut at 90% continues and installs the verified AppImage", async () => {
    const { server, request } = github(IMAGE);
    const app = await simulate(noGh, request);
    await app.apply();
    expect(server.ranges).toEqual([undefined, "bytes=45000-"]);
    expect(readFileSync(app.target).equals(Buffer.from(IMAGE))).toBe(true);
  });

  test("a release that changes during the download installs nothing", async () => {
    for (const [file, error] of [[new Uint8Array(50_000), "failed SHA-256 verification"], [new Uint8Array(60_000), "changed during the download"]] as const) {
      const { server, request } = github(IMAGE);
      server.afterFirst = { file };
      const app = await simulate(noGh, request);
      await expect(app.apply()).rejects.toThrow(error);
      expect(app.installed()).toBe("old");
      expect(readdirSync(app.root)).toEqual(["Helm.AppImage"]);
    }
  });

  test("a wrong checksum installs nothing", async () => {
    const app = await simulate((step, args) => {
      if (step !== "gh") return;
      const name = args[args.indexOf("--pattern") + 1]!;
      writeFileSync(join(args[args.indexOf("--dir") + 1]!, name), name === ASSET ? "tampered" : `${"a".repeat(64)}  ${ASSET}\n`);
      return ok;
    });
    await expect(app.apply()).rejects.toThrow("failed SHA-256 verification");
    expect(app.steps).toEqual(["gh", "gh"]);
  });

  test("a double-click starts one install", async () => {
    const app = await simulate();
    const results = await Promise.allSettled([app.apply(), app.apply()]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(String((results[1] as PromiseRejectedResult).reason)).toContain("already in progress");
  });

  test("quitting during the download is immediate and nothing gets installed", async () => {
    const app = await simulate((step) => { if (step === "gh" && !app.events.length) app.quit(); });
    await expect(app.apply()).rejects.toThrow("quitting");
    expect(app.events).toEqual(["quit lock=false"]);
    expect(app.steps).toEqual(["gh", "gh"]);
    expect(app.installed()).toBe("old");
  });

  test("a live or recordless lock is respected", async () => {
    const live = await simulate();
    mkdirSync(live.lock);
    symlinkSync(JSON.stringify({ token: "t", pid: process.pid, host: "", boot: "" }), join(live.lock, "owner"));
    await expect(live.apply()).rejects.toThrow("Another process is updating this Helm Desktop installation.");
    expect(live.installed()).toBe("old");
    expect(readdirSync(live.lock)).toEqual(["owner"]);

    const bare = await simulate();
    mkdirSync(bare.lock);
    await expect(bare.apply()).rejects.toThrow("Another process is updating this Helm Desktop installation.");
    expect(existsSync(bare.lock)).toBe(true);
    expect(bare.installed()).toBe("old");
  }, 15_000);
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
