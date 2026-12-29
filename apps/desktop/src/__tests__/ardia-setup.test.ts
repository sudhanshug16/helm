import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ArdiaSetup, ardiaConfigDir, findArdiaApp, fingerprint, openArdiaCommand, runOpenCommand } from "../../electron/ardia-setup";
import { hasModifier } from "../lib/shortcut-recorder";
import { installMockElectron } from "./mock-electron";
import { ardiaState } from "../components/ArdiaPanel";

installMockElectron();
const { trayStatus } = await import("../../electron/ardia-tray");

let dir: string, source: string, config: string;
const setup = (findApp: () => string | undefined = () => "/Applications/Ardia.app") => new ArdiaSetup({
  userData: join(dir, "user"), pluginSource: source, pageUrl: "http://helm.localhost:4242", home: dir, env: { HELM_ARDIA_CONFIG: config }, platform: "darwin", findApp,
});
const plugin = (name = "src/main.ts") => join(config, "plugins/helm", name);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "helm-ardia-")); source = join(dir, "source"); config = join(dir, "config");
  mkdirSync(join(source, "src"), { recursive: true });
  writeFileSync(join(source, "plugin.json"), "{}"); writeFileSync(join(source, "src/main.ts"), "one");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("nothing is written until the person adds Helm, and never without Ardia", () => {
  const ardia = setup(() => undefined);
  expect(ardia.keepCurrent()).toBe("off");
  expect(ardia.status()).toMatchObject({ added: false, installed: false, mode: false });
  expect(() => ardia.add()).toThrow("isn't installed");
  expect(() => ardia.setMode(true)).toThrow("first");
  expect(ardia.key).toBeUndefined();
  expect(existsSync(config)).toBe(false);
  expect(existsSync(join(dir, "user"))).toBe(false);
});

test("adding writes the plugin and a private address with a new key each time", () => {
  const ardia = setup();
  ardia.add();
  expect(readFileSync(plugin(), "utf8")).toBe("one");
  const address = JSON.parse(readFileSync(join(config, "helm.json"), "utf8"));
  expect(address).toEqual({ url: "http://helm.localhost:4242", key: ardia.key });
  for (const file of [join(config, "helm.json"), join(dir, "user/ardia.json")]) expect(statSync(file).mode & 0o777).toBe(0o600);
  const first = ardia.key;
  ardia.add();
  expect(ardia.key).not.toBe(first);
  expect(readdirSync(config).filter((name) => name.startsWith(".helm-plugin"))).toEqual([]);
});

test("a Helm update replaces our copy, and leaves one that was edited or taken out", () => {
  setup().add();
  expect(setup().keepCurrent()).toBe("current");
  writeFileSync(join(source, "src/main.ts"), "two"); writeFileSync(join(source, "src/new.ts"), "n");
  expect(setup().status().current).toBe(false);
  expect(setup().keepCurrent()).toBe("updated");
  expect(readFileSync(plugin(), "utf8")).toBe("two");
  writeFileSync(plugin(), "mine"); writeFileSync(join(source, "src/main.ts"), "three");
  expect(setup().keepCurrent()).toBe("changed");
  expect(readFileSync(plugin(), "utf8")).toBe("mine");
  expect(setup().status()).toMatchObject({ added: true, changed: true });
  rmSync(join(config, "plugins/helm"), { recursive: true });
  expect(setup().keepCurrent()).toBe("removed");
  expect(setup().status()).toMatchObject({ added: false, missing: true });
  expect(existsSync(plugin())).toBe(false);
});

test("a changed copy or a developer's link is kept beside the plugins, never deleted", () => {
  mkdirSync(join(config, "plugins"), { recursive: true });
  const work = join(dir, "work"); mkdirSync(work); writeFileSync(join(work, "keep"), "x");
  symlinkSync(work, join(config, "plugins/helm"));
  const ardia = setup();
  expect(ardia.status().changed).toBe(true);
  ardia.add();
  expect(lstatSync(join(config, "helm-plugin-kept")).isSymbolicLink()).toBe(true);
  writeFileSync(plugin(), "mine");
  ardia.remove();
  expect(readFileSync(join(config, "helm-plugin-kept-2/src/main.ts"), "utf8")).toBe("mine");
  expect(readFileSync(join(work, "keep"), "utf8")).toBe("x");
});

test("removing takes out what we wrote, forgets the key, and leaves someone else's address alone", () => {
  const ardia = setup();
  ardia.add(); ardia.setMode(true);
  expect(setup().mode).toBe(true);
  writeFileSync(join(config, "helm.json"), '{"url":"http://127.0.0.1:9","key":"theirs"}');
  ardia.remove();
  expect(existsSync(join(config, "plugins/helm"))).toBe(false);
  expect(existsSync(join(config, "helm.json"))).toBe(true);
  expect(setup().status()).toMatchObject({ added: false, mode: false });
  expect(setup().key).toBeUndefined();
});

test("finds Ardia and its config folder where Ardia looks", () => {
  expect(ardiaConfigDir("/h", {})).toBe("/h/.config/ardia");
  expect(ardiaConfigDir("/h", { XDG_CONFIG_HOME: "/x" })).toBe("/x/ardia");
  expect(ardiaConfigDir("/h", { XDG_CONFIG_HOME: "relative" })).toBe("/h/.config/ardia");
  expect(findArdiaApp(dir, { PATH: "" }, "win32")).toBeUndefined();
  expect(openArdiaCommand("/Applications/Ardia.app", "http://a", "darwin")).toEqual({ command: "/usr/bin/open", args: ["-a", "/Applications/Ardia.app", "http://a"] });
  expect(openArdiaCommand(undefined, undefined, "linux")).toBeUndefined();
});

test("the plugin this app ships is a whole manifest 3 plugin", () => {
  const files = fingerprint(resolve(import.meta.dir, "../../ardia-plugin"))!;
  const manifest = JSON.parse(readFileSync(resolve(import.meta.dir, "../../ardia-plugin/plugin.json"), "utf8"));
  expect(manifest).toMatchObject({ manifest: 3, id: "helm" });
  for (const path of [manifest.main, ...manifest.contributes.slots.map((slot: { view: string }) => slot.view)]) expect(files[path]).toBeDefined();
});

test("a hotkey needs Cmd, Ctrl or Option", () => {
  for (const ok of ["Command+J", "Control+Shift+J", "Alt+Space", "CommandOrControl+J"]) expect(hasModifier(ok)).toBe(true);
  for (const no of ["J", "Shift+J", "F5", "", "Command"]) expect(hasModifier(no)).toBe(false);
});

test("the panel always says the one next step", () => {
  const base = { supported: true, installed: true, added: true, missing: false, changed: false, current: true, connected: true, mode: false, windowShown: true };
  expect(ardiaState({ ...base, installed: false, added: false }).next).toContain("Install Ardia");
  expect(ardiaState({ ...base, added: false, missing: true, mode: true })).toMatchObject({ label: "Taken out" });
  expect(ardiaState({ ...base, connected: false }).next).toContain("Settings › Plugins");
  expect(ardiaState({ ...base, changed: true }).label).toBe("Changed copy");
  expect(ardiaState(base).label).toBe("Connected");
});

test("Ardia started by Helm keeps running however much it prints, and a failure is known", async () => {
  const log = join(dir, "log"), program = join(dir, "ardia");
  // Far past the 1 MB at which Node ends a program whose output it collects.
  writeFileSync(program, `#!/bin/sh\nhead -c 3000000 /dev/zero\nhead -c 3000000 /dev/zero >&2\necho "done $1" > "${log}"\n`, { mode: 0o755 });
  expect(await runOpenCommand(openArdiaCommand(program, "http://a", "linux"))).toBe(true);
  for (let i = 0; i < 100 && !existsSync(log); i++) await Bun.sleep(20);
  expect(readFileSync(log, "utf8").trim()).toBe("done http://a");
  expect(await runOpenCommand(undefined)).toBe(false);
  expect(await runOpenCommand({ command: "/bin/false", args: [] })).toBe(false);
  expect(await runOpenCommand({ command: join(dir, "gone"), args: [], stays: true })).toBe(false);
});

test("the menu says what is true: a connected plugin means Helm runs", () => {
  expect(trayStatus(undefined, true)).toBe("Helm is running");
  expect(trayStatus(false, false)).toBe("Helm isn't running");
  expect(trayStatus(true, false)).toContain("Settings › Plugins");
});

test("only a login item this app set is remembered as its own", () => {
  const ardia = setup(); ardia.add();
  expect(ardia.setsLogin).toBe(false);
  ardia.setLogin(true);
  expect(setup().setsLogin).toBe(true);
});
