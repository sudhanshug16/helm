import type { DictationHotkey } from "@helm/protocol";
import type { AppUpdate, DesktopClipHudState } from "../lib/desktop-bridge";
import { appUpdate } from "../lib/desktop-updates";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArdiaSetup } from "../../electron/ardia-setup";
import { Engine, engineReason } from "../../electron/engine";
import { SetupController } from "../../electron/setup";
import type { LocalPodStatus } from "../../electron/sidecar";
import { setupView, type EngineFacts, type SetupFacts } from "../lib/setup-state";
import { installMockElectron, mockTrayMenus } from "./mock-electron";

installMockElectron();
const { ArdiaTray, CalmMenu, LINUX_UPDATE_CHECK_MS, menuTitle, newsLines, trayStatus, trayTemplate, trayTitle, updateNotice } = await import("../../electron/ardia-tray");

const ready: EngineFacts = { state: "ready", port: 4242 };
const facts = (more: Partial<SetupFacts> = {}): SetupFacts => ({
  platform: "darwin", engine: ready, ardiaFound: true, ardiaRunning: false, plugin: "added", connected: true, turnedOn: true,
  permissions: { accessibility: true, microphone: true, screen: true }, permissionsSkipped: false, ...more,
});
const now = (more: Partial<SetupFacts>) => setupView(facts(more)).steps.find((step) => step.state === "now")?.id;

test("the window asks for one thing at a time, in order", () => {
  expect(now({ ardiaFound: false, plugin: "none", connected: false, turnedOn: false })).toBe("ardia");
  expect(now({ plugin: "none", connected: false, turnedOn: false })).toBe("add");
  expect(now({ connected: false, turnedOn: false })).toBe("enable");
  expect(now({ permissions: { accessibility: true, microphone: false, screen: true } })).toBe("permissions");
  expect(setupView(facts())).toMatchObject({ done: true, steps: [{ state: "done" }, { state: "done" }, { state: "done" }, { state: "done" }] });
  for (const more of [{}, { connected: false, turnedOn: false }]) {
    const view = setupView(facts(more));
    expect(view.steps.filter((step) => step.text || step.button).length).toBeLessThanOrEqual(1);
  }
});

test("a closed Ardia is fine, a plugin switched off in an open one is not", () => {
  expect(setupView(facts({ connected: false })).done).toBe(true);
  expect(now({ connected: false, ardiaRunning: true })).toBe("enable");
});

test("permissions can be skipped, and don't exist off the Mac", () => {
  const missing = { accessibility: false, microphone: false, screen: false };
  expect(setupView(facts({ permissions: missing })).skip?.action).toEqual({ type: "skipPermissions" });
  expect(setupView(facts({ permissions: missing, permissionsSkipped: true })).done).toBe(true);
  const linux = setupView({ ...facts(), permissions: undefined });
  expect(linux).toMatchObject({ done: true, permissions: [] });
  expect(linux.steps.map((step) => step.id)).toEqual(["ardia", "add", "enable"]);
});

test("every failure of the engine has plain words and one button", () => {
  for (const reason of ["portTaken", "stuck", "missing", "refused", "noPages", "stopped"] as const) {
    const view = setupView(facts({ engine: { state: "failed", reason, port: 4242, holder: "node" } }));
    expect(view.done).toBe(false);
    expect(view.problem!.text).not.toMatch(/helmd|EADDR|health|PID/);
    expect(view.problem!.button.action.type).toBe(reason === "stuck" ? "restartEngine" : "tryAgain");
  }
  expect(setupView(facts({ engine: { state: "failed", reason: "portTaken", port: 4242, holder: "node" } })).problem!.text).toContain("node is using port 4242");
  expect(setupView(facts({ engine: { state: "starting", port: 4242 } }))).toMatchObject({ done: false });
});

const pod = (more: Partial<LocalPodStatus> = {}): LocalPodStatus => ({ bundled: true, running: true, managed: true, url: "http://127.0.0.1:4242", ...more });
test("why the engine did not come up", () => {
  expect(engineReason(pod({ running: false, otherService: true }))).toBe("portTaken");
  expect(engineReason(pod({ running: false, unresponsive: true, blockingCommand: "helmd" }))).toBe("stuck");
  expect(engineReason(pod({ running: false, unresponsive: true, blockingCommand: "node" }))).toBe("portTaken");
  expect(engineReason(pod({ running: false, bundled: false }))).toBe("missing");
  expect(engineReason(pod({ running: false }))).toBe("stopped");
});

test("a crashed engine is started again by itself, and a lost link is looked at at once", async () => {
  let status = pod(), starts = 0;
  const seen: string[] = [];
  const engine = new Engine({
    sidecar: { ensure: async () => { starts++; return status; }, forceRestart: async () => status }, port: 4242, servesPages: async () => true,
    onChange: ({ state, reason }) => { seen.push(reason ?? state); }, watchMs: 10_000, retryMs: 15, linkMs: 10_000,
  });
  await engine.start(); engine.link(true);
  await Bun.sleep(20);
  status = pod({ running: false }); engine.link(false);
  await Bun.sleep(260);
  expect(engine.facts.reason).toBe("stopped");
  const before = starts; status = pod(); await Bun.sleep(200);
  expect(starts).toBeGreaterThan(before);
  expect(seen).toEqual(["ready", "stopped", "ready"]);
  engine.stop(); const last = starts; await Bun.sleep(40); expect(starts).toBe(last);
});

test("one slow answer is not a failure, three are, and a helmd that keeps dying is", async () => {
  let pages = true, pid = 1; const seen: string[] = [];
  const engine = new Engine({ sidecar: { ensure: async () => pod({ pid }), forceRestart: async () => pod({ pid }) }, port: 4242, servesPages: async () => pages, onChange: ({ state, reason }) => { seen.push(reason ?? state); }, watchMs: 5, retryMs: 5 });
  await engine.start(); engine.link(true);
  engine.stop(); expect(seen).toEqual(["ready"]);
  const slow = new Engine({ sidecar: { ensure: async () => pod(), forceRestart: async () => pod() }, port: 4242, servesPages: async () => pages, onChange: ({ state, reason }) => { seen.push(reason ?? state); }, watchMs: 100_000, retryMs: 100_000 });
  seen.length = 0; await slow.start(); slow.link(true); pages = false;
  await slow.start(); await slow.start(); expect(seen).toEqual(["ready"]);
  await slow.start(); expect(seen).toEqual(["ready", "noPages"]); slow.stop();
  pages = true; seen.length = 0;
  const dying = new Engine({ sidecar: { ensure: async () => pod({ pid: ++pid }), forceRestart: async () => pod() }, port: 4242, servesPages: async () => true, onChange: ({ state, reason }) => { seen.push(reason ?? state); }, watchMs: 100_000, retryMs: 100_000 });
  for (let i = 0; i < 4; i++) await dying.start();
  expect(seen).toEqual(["ready", "stopped"]); dying.stop();
});

test("Restart is not lost in a check that is just running", async () => {
  let restarts = 0;
  const engine = new Engine({ sidecar: { ensure: async () => { await Bun.sleep(30); return pod({ running: false, unresponsive: true }); }, forceRestart: async () => { restarts++; return pod(); } }, port: 4242, servesPages: async () => true, onChange: () => {} });
  void engine.start(); await engine.restart();
  expect([restarts, engine.facts.state]).toEqual([1, "ready"]); engine.stop();
});

test("an engine that serves no pages, or won't take this app, is a failure", async () => {
  const make = (servesPages: boolean, linkMs: number) => new Engine({ sidecar: { ensure: async () => pod(), forceRestart: async () => pod() }, port: 4242, servesPages: async () => servesPages, onChange: () => {}, linkMs });
  const a = make(false, 10_000); await a.start(); expect(a.facts.reason).toBe("noPages"); a.stop();
  const b = make(true, -1); await b.start(); expect(b.facts.reason).toBe("refused"); b.stop();
});

/* The controller, with a real plugin folder. */
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "helm-setup-")); mkdirSync(join(dir, "source")); writeFileSync(join(dir, "source/plugin.json"), "{}"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));
function controller(start: { found?: boolean; runs?: boolean; permissions?: SetupFacts["permissions"] } = {}) {
  const world = { found: true, runs: false, permissions: undefined as SetupFacts["permissions"], windows: 0, closed: 0, opened: [] as (string | undefined)[], done: 0, opens: true, web: [] as string[], ...start };
  const ardia = new ArdiaSetup({ userData: join(dir, "user"), pluginSource: join(dir, "source"), pageUrl: "http://helm.localhost:4242", home: dir, env: { HELM_ARDIA_CONFIG: join(dir, "config") } });
  const engine = { facts: ready, again: async () => {}, restart: async () => {} };
  const setup = new SetupController({
    platform: "darwin", ardia, engine, ardiaFound: async () => world.found, ardiaRuns: async () => world.runs, permissions: () => world.permissions,
    requestPermission: async () => {}, openWeb: (url) => { world.web.push(url); }, openHome: async (home = true) => { world.opened.push(home ? "home" : "back"); }, onDone: () => { world.done++; }, graceMs: 0, pollMs: 10,
    openArdia: async (url) => { world.opened.push(url); return world.opens; },
    createWindow: () => {
      world.windows++;
      let gone = false, closed = () => {};
      return { isDestroyed: () => gone, show() {}, focus() {}, webContents: { send() {} }, on: (_: string, fn: () => void) => { closed = fn; }, close() { gone = true; world.closed++; closed(); }, destroy() { gone = true; } } as never;
    },
  });
  return { world, ardia, engine, setup };
}

test("the whole way: Ardia arrives, Helm adds itself, it is switched on, the window closes and Ardia opens", async () => {
  const { world, ardia, setup } = controller({ found: false });
  await setup.openHelm();
  expect(world.windows).toBe(1);
  expect(setup.view!.steps[0]!.state).toBe("now");
  await setup.act({ type: "getArdia" }); expect(world.web).toEqual(["https://ardia.dev"]);
  world.found = true; await Bun.sleep(60);
  expect(ardia.inPlace).toBe(true);
  expect(setup.view!.steps.map((step) => step.state)).toEqual(["done", "done", "now"]);
  await setup.act({ type: "openPlugins" }); expect(world.opened).toEqual(["ardia://settings/plugins"]);
  ardia.connected = true; setup.connected(true); await Bun.sleep(1100);
  expect([world.closed, world.done, world.opened.at(-1)]).toEqual([1, 1, "home"]);
  await setup.openHelm(true); expect([world.windows, world.opened.length]).toEqual([1, 2]);
  await setup.openHelm(); expect([world.windows, world.opened.length]).toEqual([1, 3]);
  setup.dispose();
});

test("Helm taken out of Ardia comes back only when the person says so", async () => {
  const { world, ardia, setup } = controller();
  await setup.refresh(); ardia.remember("turnedOn");
  rmSync(join(dir, "config/plugins/helm"), { recursive: true });
  await setup.openHelm();
  expect(ardia.inPlace).toBe(false);
  expect(setup.view!.steps[1]).toMatchObject({ state: "now", button: { action: { type: "addPlugin" } } });
  await setup.act({ type: "addPlugin" });
  expect(ardia.inPlace).toBe(true); expect(world.windows).toBe(1);
  setup.dispose();
});

test("opened from the menu when all is well, the window stays until it is closed", async () => {
  const { world, ardia, setup } = controller();
  await setup.refresh(); ardia.connected = true; setup.connected(true); await setup.refresh();
  setup.show(false); await Bun.sleep(1000);
  expect([world.windows, world.closed, setup.view!.done]).toEqual([1, 0, true]);
  await setup.act({ type: "openArdia" }); expect([world.closed, world.opened]).toEqual([1, ["home"]]);
  setup.dispose();
});

test("another Helm in Ardia is not pushed out without a click", async () => {
  const other = new ArdiaSetup({ userData: join(dir, "other"), pluginSource: join(dir, "source"), pageUrl: "http://helm.localhost:4244", home: dir, env: { HELM_ARDIA_CONFIG: join(dir, "config") } });
  other.add();
  const { ardia, setup } = controller();
  await setup.refresh();
  expect([ardia.added, other.inPlace]).toEqual([false, true]);
  expect(setup.view!.steps[1]).toMatchObject({ state: "now", button: { action: { type: "addPlugin" } } });
  await setup.act({ type: "addPlugin" });
  expect([ardia.inPlace, other.inPlace]).toEqual([true, false]);
  setup.dispose();
});

test("a passing problem closes the window without opening anything", async () => {
  const { world, ardia, engine, setup } = controller();
  await setup.refresh(); ardia.connected = true; setup.connected(true); await setup.refresh();
  expect(world.done).toBe(1);
  engine.facts = { state: "failed", reason: "portTaken", port: 4242 }; await setup.refresh(); setup.show(true);
  engine.facts = ready; await setup.refresh(); await Bun.sleep(1000);
  expect([world.closed, world.opened]).toEqual([1, ["back"]]);
  setup.dispose();
});

test("an Ardia that doesn't open is said in the window", async () => {
  const { world, setup } = controller(); world.opens = false;
  await setup.openHelm();
  await expect(setup.act({ type: "openPlugins" })).rejects.toThrow("Open it yourself");
  setup.dispose();
});

type MenuHost = Parameters<typeof trayTemplate>[0];
const menuHost: MenuHost = {
  appRoot: "", version: "0.2.1", view: () => undefined, engine: () => ready, connected: () => true, opensAtLogin: () => undefined, setOpensAtLogin() {}, openArdia() {}, setUp() {}, quit() {},
  news: () => [], openNews() {}, showAllChats() {}, markAllRead() {}, canUpdate: true, update: () => undefined, installUpdate() {}, checkingForUpdate: () => false, checkForUpdate() {},
  clip: () => undefined, recordClip() {}, clipCommand() {}, unsentClips: () => 0, showUnsentClips() {}, hotkey: () => ({ shortcut: "RightOption", state: "on" }), fixHotkey() {},
};
const labelsOf = (host: Partial<MenuHost> = {}) => trayTemplate({ ...menuHost, ...host }).flatMap((item) => item.label ?? []);

test("the menu bar item says that Helm runs, and has no way to a window of Helm's", () => {
  expect(labelsOf({ opensAtLogin: () => true })).toEqual(["Helm 0.2.1 is running", "Record a Clip…", "Open Ardia", "Set Up…", "Open at Login", "Check for Updates…", "Quit Helm"]);
  expect(trayStatus({ state: "failed", port: 4242 }, true, undefined, "0.2.1")).toBe("Helm isn't running");
  expect(trayStatus(ready, false, undefined, "0.2.1")).toBe("Helm isn't set up yet");
  expect(trayStatus(ready, false, setupView(facts({ connected: false })), "0.2.1")).toBe("Helm 0.2.1 is running");
});

test("a dictation key that doesn't work is said in the menu bar item, in one line that helps", () => {
  let pressed = 0;
  const host = { ...menuHost, canUpdate: false, fixHotkey: () => { pressed++; } };
  const lines = (hotkey: DictationHotkey) => trayTemplate({ ...host, hotkey: () => hotkey }).flatMap((item) => item.label ?? []);
  const key = process.platform === "darwin" ? "Right Option" : "Right Alt";
  expect(lines({ shortcut: "RightOption", state: "permission" })).toEqual(["Helm 0.2.1 is running", `${key} Needs Accessibility…`, "Record a Clip…", "Open Ardia", "Set Up…", "Quit Helm"]);
  expect(lines({ shortcut: "RightOption", state: "restart" })[1]).toBe(`Restart Helm to Use ${key}`);
  expect(lines({ shortcut: "RightOption", state: "failed" })[1]).toBe(`${key} Stopped Working. Try Again`);
  // Trying again would not help.
  expect(lines({ shortcut: "RightOption", state: "unusable" })[1]).toBe(`${key} Can't Be Used Here. Choose Another…`);
  expect(lines({ shortcut: "Alt+Space", state: "failed" })[1]).toContain("Is Used by Another App…");
  for (const state of ["on", "off"] as const) expect(lines({ shortcut: "RightOption", state })).toEqual(["Helm 0.2.1 is running", "Record a Clip…", "Open Ardia", "Set Up…", "Quit Helm"]);
  (trayTemplate({ ...host, hotkey: () => ({ shortcut: "RightOption", state: "permission" }) })[1]!.click as () => void)();
  expect(pressed).toBe(1);
});

test("there is always one line about updates, and only a build that can't have any has none", () => {
  const pressed: string[] = [];
  const line = (host: Partial<MenuHost>) => trayTemplate({ ...menuHost, installUpdate: () => { pressed.push("install"); }, checkForUpdate: () => { pressed.push("check"); }, ...host }).filter((item) => /Updat/.test(item.label ?? ""));
  const update = (installing: boolean): Partial<MenuHost> => ({ update: (): AppUpdate => ({ version: "0.2.2", installing }) });
  const lines = [line({}), line({ checkingForUpdate: () => true }), line(update(false)), line({ ...update(false), checkingForUpdate: () => true }), line(update(true))];
  expect(lines.map((all) => all.map(({ label, enabled }) => [label, enabled ?? true]))).toEqual([
    [["Check for Updates…", true]], [["Checking for Updates…", false]], [["Update to Latest (0.2.2)", true]], [["Checking for Updates…", false]], [["Updating to 0.2.2…", false]],
  ]);
  for (const [item] of [lines[0]!, lines[2]!]) (item!.click as () => void)();
  expect(pressed).toEqual(["check", "install"]);
  expect(line({ canUpdate: false })).toEqual([]);
  const client = { clientId: "c", version: "0.2.1", platform: "darwin-arm64", canSelfUpdate: true } as never, status = { latestVersion: "0.2.2", pods: [], clients: [] } as never;
  expect(appUpdate({ updateStatus: status, updateClient: client })).toEqual({ version: "0.2.2", installing: false });
  expect(appUpdate({ updateStatus: status, updateClient: client, clientUpdating: "0.2.2" })).toEqual({ version: "0.2.2", installing: true });
  expect([appUpdate({ updateStatus: null }), appUpdate({ updateStatus: { latestVersion: "0.2.1", pods: [], clients: [] } as never, updateClient: client })]).toEqual([undefined, undefined]);
});

test("opening the tray menu triggers a quiet update refresh and updates the line; Linux falls back to a 15-minute timer", async () => {
  mockTrayMenus.length = 0;
  let refreshes = 0;
  let current: AppUpdate | undefined = { version: "0.2.24", installing: false };
  const tray = new ArdiaTray({
    ...menuHost,
    platform: "darwin",
    update: () => current,
    refreshUpdate: () => {
      refreshes++;
      current = { version: "0.2.25", installing: false };
      tray.refresh();
    },
  });
  const firstMenu = mockTrayMenus.at(-1)!;
  expect((firstMenu.template as { label?: string }[]).some((item) => item.label === "Update to Latest (0.2.24)")).toBe(true);
  firstMenu.emit("menu-will-show");
  expect(refreshes).toBe(1);
  // While open, CalmMenu waits to rebuild until close, then shows the newer release.
  firstMenu.emit("menu-will-close");
  await Bun.sleep(10);
  expect((mockTrayMenus.at(-1)!.template as { label?: string }[]).some((item) => item.label === "Update to Latest (0.2.25)")).toBe(true);
  // While installing, opening the menu does not trigger another refresh.
  current = { version: "0.2.25", installing: true };
  tray.refresh();
  mockTrayMenus.at(-1)!.emit("menu-will-show");
  expect(refreshes).toBe(1);
  tray.destroy();

  // On Linux, Tray context menus do not emit menu-will-show, so a 15-minute timer polls quietly.
  jest.useFakeTimers();
  try {
    let linuxRefreshes = 0;
    const linuxTray = new ArdiaTray({
      ...menuHost,
      platform: "linux",
      refreshUpdate: () => { linuxRefreshes++; },
    });
    jest.advanceTimersByTime(LINUX_UPDATE_CHECK_MS - 1);
    expect(linuxRefreshes).toBe(0);
    jest.advanceTimersByTime(1);
    expect(linuxRefreshes).toBe(1);
    linuxTray.destroy();
    jest.advanceTimersByTime(LINUX_UPDATE_CHECK_MS);
    expect(linuxRefreshes).toBe(1);
  } finally {
    jest.useRealTimers();
  }
});

test("what a check found is said in plain words", () => {
  expect(updateNotice({ latest: "0.2.1", newer: false, fits: false }, "0.2.1")).toBe("Helm 0.2.1 is the newest version.");
  expect(updateNotice({ latest: "0.2.2", newer: true, fits: true }, "0.2.1")).toBe("Helm 0.2.2 is out. You can update from Helm's menu or in its settings.");
  expect(updateNotice({ latest: "0.2.2", newer: true, fits: false }, "0.2.1")).toContain("no download for this computer yet");
});

test("the menu names the chats its number counts, and a press opens one", () => {
  const opened: (string | undefined)[] = [], one = (kind: "new" | "waiting", id: string | undefined, title: string) => ({ kind, title, ...(id && { id }) });
  expect(labelsOf({ news: () => [one("new", "a", "Budget")] }).slice(0, 5)).toEqual(["Helm 0.2.1 is running", "New", "Budget", "Mark All as Read", "Record a Clip…"]);
  const both = [one("waiting", "w", "Staging key"), one("waiting", undefined, "API key"), one("new", "a", "Same"), one("new", "b", "Same")];
  expect(labelsOf({ news: () => both }).slice(1, 8)).toEqual(["Waiting for You", "Staging key", "API key", "New", "Same", "Same", "Mark All as Read"]);
  for (const item of newsLines({ ...menuHost, news: () => both, openNews: ({ id }) => { opened.push(id); } })) if (item.click && !/Mark/.test(item.label!)) (item.click as () => void)();
  expect(opened).toEqual(["w", undefined, "a", "b"]);
  // Nobody reads away what waits for them.
  expect(labelsOf({ news: () => [one("waiting", "w", "Staging key")] })).not.toContain("Mark All as Read");
  const many = Array.from({ length: 12 }, (_, i) => one("new", `c${i}`, `Chat ${i}`)), labels = labelsOf({ news: () => many });
  expect(labels.filter((label) => /^Chat /.test(label))).toHaveLength(8); expect(labels.slice(10, 12)).toEqual(["Show All Chats", "Mark All as Read"]); expect(trayTitle(undefined, many.length)).toBe("12");
  // While a clip is recorded its controls stay first.
  expect(labelsOf({ clip: () => ({ phase: "recording" }), news: () => many.slice(0, 1) }).slice(1, 6)).toEqual(["Stop Recording", "Pause", "Discard Recording", "New", "Chat 0"]);
});

test("a title fits in a menu, whatever is in it", () => {
  expect(menuTitle("Q&A &  R\nplans")).toBe("Q&&A && R plans"); expect(menuTitle("  ")).toBe("Chat");
  const long = menuTitle("Compare the prices of three hosting offers for the new site"); expect(long).toBe("Compare the prices of three hosting offers…"); expect([...long].length).toBeLessThanOrEqual(44);
  // Letters that belong together are never cut apart.
  expect(menuTitle("नमस्ते ".repeat(12)).endsWith("…")).toBe(true); expect(menuTitle("👩‍👩‍👧".repeat(50))).toBe(`${"👩‍👩‍👧".repeat(43)}…`);
});

test("a menu that is open stays: a new one waits until it is closed, and only the last one counts", () => {
  const set: string[] = [], menu = new CalmMenu<string>((next) => { set.push(next); });
  menu.want("a"); menu.want("a"); menu.want("b"); expect(set).toEqual(["a", "b"]);
  menu.opened(); menu.want("c"); menu.want("d"); expect(set).toEqual(["a", "b"]); menu.closed(); expect(set).toEqual(["a", "b", "d"]);
  menu.opened(); menu.want("e"); menu.want("d"); menu.closed(); expect(set).toEqual(["a", "b", "d"]);
  menu.closed(); menu.want("f"); expect(set.at(-1)).toBe("f");
});

test("the menu bar item shows a recording, with Stop at the top, and recordings that were not sent", () => {
  const pressed: string[] = [];
  const host = { ...menuHost, clipCommand: (action: string) => { pressed.push(action); } };
  const labels = (clip: DesktopClipHudState) => trayTemplate({ ...host, canUpdate: false, clip: () => clip }).flatMap((item) => item.label ?? []);
  expect(labels({ phase: "recording", durationMs: 1000 })).toEqual(["Recording a clip", "Stop Recording", "Pause", "Discard Recording", "Open Ardia", "Set Up…", "Quit Helm"]);
  expect(labels({ phase: "paused" })).toEqual(["Recording is paused", "Stop Recording", "Resume", "Discard Recording", "Open Ardia", "Set Up…", "Quit Helm"]);
  for (const phase of ["starting", "countdown"] as const) expect(labels({ phase })).toEqual(["Recording a clip", "Stop Recording", "Discard Recording", "Open Ardia", "Set Up…", "Quit Helm"]);
  for (const item of trayTemplate({ ...host, clip: () => ({ phase: "recording" }) }).slice(2, 5)) (item.click as () => void)();
  expect(pressed).toEqual(["stop", "toggle-pause", "cancel"]);
  expect([undefined, { phase: "countdown", countdown: 2 }, { phase: "recording", durationMs: 65_400 }, { phase: "paused", durationMs: 3000 }].map((clip) => trayTitle(clip as never, 4))).toEqual(["4", "2…", "● 1:05", "Paused 0:03"]);
  // Otherwise only how many chats have something new, if any.
  expect([trayTitle(undefined, 0), trayTitle(undefined, 250)]).toEqual(["", "99+"]);
  expect(trayTemplate({ ...host, clip: () => undefined, unsentClips: () => 2 }).flatMap((item) => item.label ?? [])).toContain("Show 2 Recordings Not in Clips Yet");
});

test("the app has four pages, and none is Helm's interface", () => {
  const read = (path: string) => readFileSync(join(import.meta.dir, "../..", path), "utf8");
  const main = read("electron/main.ts");
  expect([...main.matchAll(/loadPage\(win, "([^"]+)"/g)].map((found) => found[1]).sort()).toEqual(["background.html", "recorder.html", "search.html", "setup.html"]);
  expect(main.match(/new BrowserWindow\(/g)).toHaveLength(4);
  // It draws the picture of a clip on a timer, and nobody ever sees it.
  expect(main).toMatch(/pagePreferences\("preload\.cjs"\), backgroundThrottling: false/);
  expect(main).not.toMatch(/index\.html"\)\s*,\s*\{ query|BrowserManager|page\??\.(show|focus|restore)\(/);
  expect(read("src/background.ts")).not.toMatch(/AppShell|PopoutShell|react-dom/);
  expect(read("src/setup.tsx") + read("src/components/SetupWindow.tsx") + read("src/recorder.tsx") + read("src/components/RecorderPanel.tsx") + read("src/search.tsx") + read("src/components/SearchPanel.tsx")).not.toMatch(/useHelmStore|helmDesktop/);
});
