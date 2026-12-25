import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { installMockElectron } from "./mock-electron";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { MAC_PANEL_ADDON as BUILD_ADDON_NAME, macPanelAddonPlan } from "../../scripts/prepare-sidecar";
import {
  findMacPanelAddon, frontmostAppName, MAC_PANEL_ADDON, macPanelAddonCandidates, preventPanelActivation, resetMacPanelAddonForTests,
  type MacPanelAddon,
} from "../../electron/mac-panel";
import { diagTail, resetDiagnosticsForTests } from "../../electron/diagnostics";

installMockElectron();
const { ScreenPointManager } = await import("../../electron/screen-point");

const DESKTOP = join(import.meta.dir, "..", "..");
const read = (rel: string) => readFileSync(join(DESKTOP, rel), "utf8");
const HANDLE = Buffer.alloc(8, 7);

function fakeWindow(opts: { destroyed?: boolean; handle?: Buffer; throws?: boolean } = {}) {
  let handleCalls = 0;
  return {
    isDestroyed: () => opts.destroyed === true,
    getNativeWindowHandle: () => {
      handleCalls++;
      if (opts.throws) throw new Error("no handle");
      return opts.handle ?? HANDLE;
    },
    get handleCalls() { return handleCalls; },
  };
}

function fakeAddon(result: unknown = true) {
  const calls: Array<{ handle: Buffer; prevents: boolean | undefined }> = [];
  const addon: MacPanelAddon = {
    setPreventsActivation: (handle, prevents) => {
      calls.push({ handle, prevents });
      if (result instanceof Error) throw result;
      return result as boolean;
    },
  };
  return { addon, calls };
}

beforeEach(() => {
  resetMacPanelAddonForTests();
  resetDiagnosticsForTests();
});
afterEach(() => resetMacPanelAddonForTests());

/* ------------------------------------------------------------------------- */
/* Build plan                                                                 */
/* ------------------------------------------------------------------------- */

describe("macPanelAddonPlan", () => {
  test("darwin-arm64 / darwin-x64 on a Mac compile the addon with clang++ (no node-gyp)", () => {
    const arm = macPanelAddonPlan("darwin-arm64", "darwin", "/d")!;
    expect(arm.source).toBe("/d/scripts/helm-mac-panel.mm");
    expect(arm.outfile).toBe("/d/resources/bin/helm-mac-panel.node");
    expect(arm.command).toEqual([
      "clang++", "-O2", "-std=c++17", "-ObjC++", "-fobjc-arc", "-bundle", "-undefined", "dynamic_lookup",
      "-target", "arm64-apple-macos13.0", "-framework", "Cocoa", "-o", "/d/resources/bin/helm-mac-panel.node", "/d/scripts/helm-mac-panel.mm",
    ]);
    const x64 = macPanelAddonPlan("darwin-x64", "darwin", "/d")!;
    expect(x64.command).toContain("x86_64-apple-macos13.0");
    expect(BUILD_ADDON_NAME).toBe(MAC_PANEL_ADDON);
  });

  test("skipped for non-macOS targets and non-macOS hosts", () => {
    expect(macPanelAddonPlan("linux-x64", "darwin", "/d")).toBeUndefined();
    expect(macPanelAddonPlan("windows-x64", "darwin", "/d")).toBeUndefined();
    expect(macPanelAddonPlan("darwin-arm64", "linux", "/d")).toBeUndefined();
    expect(macPanelAddonPlan("darwin-x64", "win32", "/d")).toBeUndefined();
  });

  test("prepare-sidecar builds it right after the Swift helpers, and it ships signed in Resources/bin", () => {
    const prepare = read("scripts/prepare-sidecar.ts");
    const main = prepare.slice(prepare.indexOf("if (import.meta.main)"));
    expect(main.indexOf("buildScreenPointHelper(target)")).toBeGreaterThan(-1);
    expect(main.indexOf("buildMacPanelAddon(target)")).toBeGreaterThan(main.indexOf("buildScreenPointHelper(target)"));
    const builder = read("electron-builder.yml");
    expect(builder).toMatch(/from: resources\/bin\s+to: bin/);
    // `.node` must not be skipped by @electron/osx-sign (hardened runtime needs it signed).
    const signIgnore = builder.slice(builder.indexOf("signIgnore:"), builder.indexOf("extendInfo:"));
    expect(signIgnore).not.toContain("node");
    expect(read("assets/entitlements.mac.plist")).toContain("com.apple.security.cs.disable-library-validation");
  });
});

/* ------------------------------------------------------------------------- */
/* Addon source guards                                                        */
/* ------------------------------------------------------------------------- */

describe("helm-mac-panel.mm", () => {
  const src = read("scripts/helm-mac-panel.mm");

  test("only calls the private selector when the window responds to it, through a typed objc_msgSend", () => {
    expect(src).toContain('NSSelectorFromString(@"_setPreventsActivation:")');
    expect(src).toContain("[window respondsToSelector:sel]");
    expect(src).toContain("((void (*)(id, SEL, BOOL))objc_msgSend)(window, sel, prevents ? YES : NO)");
    expect(src.indexOf("respondsToSelector:sel")).toBeLessThan(src.indexOf("objc_msgSend)(window"));
  });

  test("can never crash the main process", () => {
    expect(src).toContain("@autoreleasepool");
    expect(src).toContain("@try");
    expect(src).toContain("@catch (NSException*");
    expect(src).toContain("[NSThread isMainThread]");
    expect(src).toContain("(__bridge NSView*)raw");
    expect(src).toContain("[view window]");
  });

  test("validates a pointer-sized Buffer and copies it alignment-safely", () => {
    expect(src).toContain("napi_is_buffer(env, argv[0], &is_buffer)");
    expect(src).toContain("length == sizeof(void*)");
    expect(src).toContain("memcpy(&raw, data, sizeof(void*))");
    // A non-boolean second argument is rejected; omitted / undefined means `true`.
    expect(src).toContain("bool prevents = true;");
    expect(src).toContain("type == napi_undefined");
  });

  // Every hand-written Node-API prototype must match the real headers (a mismatch is a hard compile error).
  const nodeHeaders = (() => {
    const node = spawnSync("node", ["-p", "process.execPath"], { encoding: "utf8" });
    const dir = node.status === 0 ? join(dirname(dirname(node.stdout.trim())), "include", "node") : "";
    return dir && existsSync(join(dir, "node_api.h")) ? dir : undefined;
  })();
  const clang = spawnSync("clang++", ["--version"]).status === 0;
  test.skipIf(!nodeHeaders || !clang)("Node-API declarations match node_api.h (clang++ ABI check)", () => {
    const check = spawnSync("clang++", [
      "-std=c++17", "-Wall", "-Wextra", "-Werror", "-x", "c++", "-DNAPI_VERSION=8", "-DHELM_NAPI_ABI_CHECK",
      `-I${nodeHeaders}`, "-include", "node_api.h", "-fsyntax-only", join(DESKTOP, "scripts/helm-mac-panel.mm"),
    ], { encoding: "utf8" });
    expect(check.stderr).toBe("");
    expect(check.status).toBe(0);
  });

  test.skipIf(!nodeHeaders || !clang || process.platform !== "linux")("both functions load and answer through Node-API (stubbed Cocoa half)", () => {
    const dir = mkdtempSync(join(tmpdir(), "helm-mac-panel-"));
    try {
      const out = join(dir, "stub.node");
      const build = spawnSync("clang++", [
        "-std=c++17", "-x", "c++", "-DHELM_MAC_PANEL_TEST_STUB", "-shared", "-fPIC", "-o", out, join(DESKTOP, "scripts/helm-mac-panel.mm"),
      ], { encoding: "utf8" });
      expect(build.stderr).toBe("");
      const run = spawnSync("node", ["-e", `
        const m = { exports: {} };
        process.dlopen(m, process.argv[1]);
        console.log(JSON.stringify([Object.keys(m.exports), m.exports.frontmostAppName(), m.exports.setPreventsActivation(Buffer.alloc(8))]));
      `, out], { encoding: "utf8" });
      expect(run.stdout.trim()).toBe('[["setPreventsActivation","frontmostAppName"],"Stub App",false]');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("registers like NAPI_MODULE in node_api.h (symbol-based, NAPI_VERSION 8)", () => {
    expect(src).toContain("int32_t node_api_module_get_api_version_v1(void) { return 8; }");
    expect(src).toContain("napi_value napi_register_module_v1(napi_env env, napi_value exports)");
    expect(src).toContain('"setPreventsActivation"');
    expect(src).not.toContain("#include <node_api.h>");
  });
});

/* ------------------------------------------------------------------------- */
/* Loader + wrapper                                                           */
/* ------------------------------------------------------------------------- */

describe("findMacPanelAddon", () => {
  test("prefers the packaged Resources/bin, then the dev app root, then next to the main bundle", () => {
    expect(macPanelAddonCandidates("/App/Contents/Resources", "/repo/apps/desktop", "/repo/apps/desktop/dist-electron")).toEqual([
      "/App/Contents/Resources/bin/helm-mac-panel.node",
      "/repo/apps/desktop/resources/bin/helm-mac-panel.node",
    ]);
    expect(macPanelAddonCandidates(undefined, undefined, "/x/dist-electron")).toEqual(["/x/resources/bin/helm-mac-panel.node"]);
    expect(macPanelAddonCandidates(undefined, undefined, undefined)).toEqual([]);
  });

  test("returns the first existing candidate", () => {
    const packaged = "/App/Contents/Resources/bin/helm-mac-panel.node";
    const dev = "/repo/apps/desktop/resources/bin/helm-mac-panel.node";
    expect(findMacPanelAddon("/repo/apps/desktop", "/App/Contents/Resources", (p) => p === packaged || p === dev)).toBe(packaged);
    expect(findMacPanelAddon("/repo/apps/desktop", "/App/Contents/Resources", (p) => p === dev)).toBe(dev);
    expect(findMacPanelAddon("/repo/apps/desktop", "/App/Contents/Resources", () => false)).toBeUndefined();
  });
});

describe("preventPanelActivation", () => {
  test("no-op off macOS (never loads the addon)", () => {
    let loads = 0;
    for (const platform of ["linux", "win32"] as const) {
      expect(preventPanelActivation(fakeWindow(), { platform, loadAddon: () => { loads++; return fakeAddon().addon; } })).toBe(false);
    }
    expect(loads).toBe(0);
  });

  test("applies to the window's native handle on macOS", () => {
    const { addon, calls } = fakeAddon(true);
    const win = fakeWindow();
    expect(preventPanelActivation(win, { platform: "darwin", loadAddon: () => addon })).toBe(true);
    expect(calls).toEqual([{ handle: HANDLE, prevents: true }]);
    expect(diagTail().some((e) => e.msg === "mac panel activation prevented")).toBe(true);
  });

  test("false when the selector is unavailable (addon returns false)", () => {
    const { addon } = fakeAddon(false);
    expect(preventPanelActivation(fakeWindow(), { platform: "darwin", loadAddon: () => addon })).toBe(false);
    expect(diagTail().some((e) => e.level === "warn" && e.msg.includes("_setPreventsActivation unavailable"))).toBe(true);
  });

  test("destroyed windows and windows without a native handle are skipped", () => {
    const { addon, calls } = fakeAddon(true);
    const destroyed = fakeWindow({ destroyed: true });
    expect(preventPanelActivation(destroyed, { platform: "darwin", loadAddon: () => addon })).toBe(false);
    expect(destroyed.handleCalls).toBe(0);
    expect(preventPanelActivation({ isDestroyed: () => false }, { platform: "darwin", loadAddon: () => addon })).toBe(false);
    expect(preventPanelActivation(undefined, { platform: "darwin", loadAddon: () => addon })).toBe(false);
    expect(calls).toHaveLength(0);
  });

  test("a missing addon is looked up once and never retried", () => {
    let loads = 0;
    const loadAddon = () => { loads++; return undefined; };
    expect(preventPanelActivation(fakeWindow(), { platform: "darwin", loadAddon })).toBe(false);
    expect(preventPanelActivation(fakeWindow(), { platform: "darwin", loadAddon })).toBe(false);
    expect(loads).toBe(1);
    expect(diagTail().filter((e) => e.msg.startsWith("mac panel addon missing"))).toHaveLength(1);
  });

  test("a load failure is logged once and cached", () => {
    let loads = 0;
    const loadAddon = (): MacPanelAddon => { loads++; throw new Error("dlopen failed"); };
    expect(preventPanelActivation(fakeWindow(), { platform: "darwin", loadAddon })).toBe(false);
    expect(preventPanelActivation(fakeWindow(), { platform: "darwin", loadAddon })).toBe(false);
    expect(loads).toBe(1);
    expect(diagTail().some((e) => e.msg === "mac panel addon failed to load")).toBe(true);
  });

  test("a successful load is reused; a throwing call or handle never escapes", () => {
    let loads = 0;
    const throwing = fakeAddon(new Error("boom"));
    const loadAddon = () => { loads++; return throwing.addon; };
    expect(preventPanelActivation(fakeWindow(), { platform: "darwin", loadAddon })).toBe(false);
    expect(preventPanelActivation(fakeWindow({ throws: true }), { platform: "darwin", loadAddon })).toBe(false);
    expect(loads).toBe(1);
    expect(throwing.calls).toHaveLength(1);
    expect(diagTail().some((e) => e.msg === "mac panel: preventing activation failed")).toBe(true);
  });

  test("an addon without setPreventsActivation counts as missing", () => {
    expect(preventPanelActivation(fakeWindow(), { platform: "darwin", loadAddon: () => ({}) as MacPanelAddon })).toBe(false);
  });

  test("the default loader finds nothing in a checkout without the macOS build (no throw)", () => {
    expect(preventPanelActivation(fakeWindow(), { platform: "darwin", appRoot: "/nonexistent/helm" })).toBe(false);
  });
});

describe("frontmostAppName", () => {
  const withName = (frontmost: () => unknown): MacPanelAddon => ({ ...fakeAddon().addon, frontmostAppName: frontmost as () => string });

  test("returns the addon's name on macOS and never loads it elsewhere", () => {
    let loads = 0;
    const loadAddon = () => { loads++; return withName(() => " Slack\n"); };
    expect(frontmostAppName({ platform: "linux", loadAddon })).toBeUndefined();
    expect(frontmostAppName({ platform: "win32", loadAddon })).toBeUndefined();
    expect(loads).toBe(0);
    expect(frontmostAppName({ platform: "darwin", loadAddon })).toBe("Slack");
    expect(frontmostAppName({ platform: "darwin", loadAddon })).toBe("Slack");
    expect(loads).toBe(1);
  });

  test("undefined when the addon is missing, older, throws or has no answer", () => {
    const cases: Array<() => MacPanelAddon | undefined> = [
      () => undefined,
      () => { throw new Error("dlopen failed"); },
      () => fakeAddon().addon,
      () => withName(() => { throw new Error("boom"); }),
      () => withName(() => undefined),
      () => withName(() => ""),
      () => withName(() => 42),
    ];
    for (const loadAddon of cases) {
      resetMacPanelAddonForTests();
      expect(frontmostAppName({ platform: "darwin", loadAddon })).toBeUndefined();
    }
  });

  test("an older addon without it still keeps panels from activating Helm", () => {
    const { addon } = fakeAddon(true);
    expect(frontmostAppName({ platform: "darwin", loadAddon: () => addon })).toBeUndefined();
    expect(preventPanelActivation(fakeWindow(), { platform: "darwin", loadAddon: () => addon })).toBe(true);
  });
});

/* ------------------------------------------------------------------------- */
/* Every floating panel calls it before it is first shown                     */
/* ------------------------------------------------------------------------- */

describe("floating panels prevent activation before showing", () => {
  const before = (src: string, call: string, ...later: string[]) => {
    const at = src.indexOf(call);
    expect(at).toBeGreaterThan(-1);
    for (const marker of later) {
      const next = src.indexOf(marker, at);
      expect(next).toBeGreaterThan(at);
    }
  };

  test("Point & Ask overlay + popover (createPointWindow)", () => {
    const src = read("electron/screen-point.ts");
    const fn = src.slice(src.indexOf("private createPointWindow("), src.indexOf("private setState("));
    expect(fn.indexOf("new BrowserWindow(")).toBeLessThan(fn.indexOf("preventPanelActivation(win"));
    before(fn, "preventPanelActivation(win, { appRoot: this.opts.appRoot", "void win.loadURL(", "win.show();");
  });

  test("Dictation Pill (ensureHud)", () => {
    const src = read("electron/dictation.ts");
    const fn = src.slice(src.indexOf("private ensureHud()"));
    before(fn, "preventPanelActivation(hud, { appRoot: this.opts.appRoot", "void hud.loadURL(");
    expect(fn.indexOf("new BrowserWindow(options)")).toBeLessThan(fn.indexOf("preventPanelActivation(hud"));
  });

  test("notification banners", () => {
    const src = read("electron/notification-banners.ts");
    expect(src.indexOf("new BrowserWindow(")).toBeLessThan(src.indexOf("preventPanelActivation(win"));
    before(src, "preventPanelActivation(win", "win.showInactive();", "void win.loadURL(");
  });

  test("Clips camera bubble", () => {
    const src = read("electron/clip-camera-bubble.ts");
    const fn = src.slice(src.indexOf("private ensureWindow()"));
    expect(fn.indexOf("this.deps.createWindow()")).toBeLessThan(fn.indexOf("preventPanelActivation(win"));
    before(fn, "preventPanelActivation(win", "void win.loadURL(");
  });

  test("Point & Ask only raises Helm's main window on Open in Helm or when Helm was focused at start", () => {
    const src = read("electron/screen-point.ts");
    expect(src.match(/main\.show\(\)/g)).toHaveLength(1);
    expect(src.match(/main\.focus\(\)/g)).toHaveLength(1);
    const openThread = src.slice(src.indexOf("private openThread("), src.indexOf("private async openAccessibilitySettings("));
    expect(openThread).toContain("main.show();");
    const close = src.slice(src.indexOf("closeSession(reason: string)"), src.indexOf("/* --------------------------- overlay / popover IPC"));
    expect(close).toContain("const helmWin = session.helmWindowAtStart;");
    expect(close).toContain("helmWin.focus()");
  });
});

/* ------------------------------------------------------------------------- */
/* Point & Ask: the composer stays ordered in until the overlay is up         */
/* ------------------------------------------------------------------------- */

type Ev = string;
function fakePanel(log: Ev[], name: string) {
  let visible = true;
  return {
    isDestroyed: () => false,
    isVisible: () => visible,
    setOpacity: (v: number) => log.push(`${name}.opacity(${v})`),
    setIgnoreMouseEvents: (v: boolean) => log.push(`${name}.ignoreMouse(${v})`),
    hide: () => { visible = false; log.push(`${name}.hide`); },
    show: () => { visible = true; log.push(`${name}.show`); },
    focus: () => log.push(`${name}.focus`),
    destroy: () => log.push(`${name}.destroy`),
    setBounds: () => log.push(`${name}.setBounds`),
    webContents: { send: () => {}, isDestroyed: () => false },
  };
}

function pointHarness(platform: NodeJS.Platform) {
  const helper = { available: false, stop: () => {}, dispose: () => {}, permission: async () => true };
  const manager = new ScreenPointManager({
    mainWindow: () => undefined, preloadPath: "/x/preload.cjs", platform, helper: helper as never, screenshotDir: "/tmp/helm-point-test",
  });
  const log: Ev[] = [];
  const popover = fakePanel(log, "popover");
  const overlay = fakePanel(log, "overlay");
  const session = {
    id: "pt_test", display: { id: 1, bounds: { x: 0, y: 0, width: 800, height: 600 }, workArea: { x: 0, y: 0, width: 800, height: 600 } },
    popover, hits: new Map(), nextToken: 1, insertId: 0, shownAt: 0,
    popoverState: { phase: "compose", theme: "dark", isMac: platform === "darwin", kind: "plain", appLabel: "", summary: "", snippet: "", agents: [] },
  };
  const m = manager as unknown as Record<string, unknown> & {
    session: unknown; createPointWindow: (...args: unknown[]) => unknown;
    point(s: unknown): { ok: boolean }; parkPopover(s: unknown): void; cancelPoint(): void; setEscape(v: boolean): void;
  };
  m.session = session;
  m.createPointWindow = (_s: unknown, _b: unknown, kind: unknown) => { log.push(`create(${String(kind)})`); return overlay; };
  m.setEscape = () => {};
  return { manager: m, session, log, popover };
}

describe("Point & Ask: entering pointing mode", () => {
  test("macOS: the composer fades + goes click-through before the overlay exists, hides only once it shows", () => {
    const { manager, session, log } = pointHarness("darwin");
    expect(manager.point(session).ok).toBe(true);
    expect(log).toEqual(["popover.opacity(0)", "popover.ignoreMouse(true)", "create(overlay)"]);
    // Overlay did-finish-load → shown → park the invisible composer.
    manager.parkPopover(session);
    expect(log.slice(3)).toEqual(["popover.hide"]);
  });

  test("macOS: cancelling restores opacity and clicks before re-showing and focusing the composer", () => {
    const { manager, session, log } = pointHarness("darwin");
    manager.point(session);
    manager.parkPopover(session);
    log.length = 0;
    manager.cancelPoint();
    expect(log).toEqual(["overlay.destroy", "popover.opacity(1)", "popover.ignoreMouse(false)", "popover.show", "popover.focus"]);
  });

  test("cancelling before the overlay loaded still brings the composer back", () => {
    const { manager, session, log } = pointHarness("darwin");
    manager.point(session);
    log.length = 0;
    manager.cancelPoint();
    expect(log).toEqual(["overlay.destroy", "popover.opacity(1)", "popover.ignoreMouse(false)", "popover.show", "popover.focus"]);
  });

  test("other platforms keep hiding the composer immediately", () => {
    const { manager, session, log } = pointHarness("linux");
    manager.point(session);
    expect(log).toEqual(["popover.hide", "create(overlay)"]);
  });

  test("the overlay's first show parks the composer; selecting reveals it the same way as cancelling", () => {
    const src = read("electron/screen-point.ts");
    const load = src.slice(src.indexOf('win.webContents.once("did-finish-load"'), src.indexOf('win.on("blur"'));
    expect(load.indexOf("win.show();")).toBeLessThan(load.indexOf("this.parkPopover(session)"));
    expect(load).toContain('kind === "overlay" && session.overlay === win && !session.selected');
    const compose = src.slice(src.indexOf("private async beginCompose("), src.indexOf("private send("));
    expect(compose).toContain("this.revealPopover(session);");
    expect(compose).not.toContain("session.popover.show();");
  });
});
