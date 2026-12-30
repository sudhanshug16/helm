import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ArdiaSetup, ardiaConfigDir, findArdiaApp, fingerprint, openArdiaCommand, runOpenCommand } from "../../electron/ardia-setup";
import { hasModifier } from "../lib/shortcut-recorder";

let dir: string, source: string, config: string;
const setup = () => new ArdiaSetup({
  userData: join(dir, "user"), pluginSource: source, pageUrl: "http://helm.localhost:4242", home: dir, env: { HELM_ARDIA_CONFIG: config }, platform: "darwin",
});
const plugin = (name = "src/main.ts") => join(config, "plugins/helm", name);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "helm-ardia-")); source = join(dir, "source"); config = join(dir, "config");
  mkdirSync(join(source, "src"), { recursive: true });
  writeFileSync(join(source, "plugin.json"), "{}"); writeFileSync(join(source, "src/main.ts"), "one");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

test("nothing is written until Helm is added", () => {
  const ardia = setup();
  expect(ardia.keepCurrent()).toBe("off");
  expect([ardia.added, ardia.inPlace, ardia.key]).toEqual([false, false, undefined]);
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
  expect(setup().keepCurrent()).toBe("updated");
  expect(readFileSync(plugin(), "utf8")).toBe("two");
  writeFileSync(plugin(), "mine"); writeFileSync(join(source, "src/main.ts"), "three");
  expect(setup().keepCurrent()).toBe("changed");
  expect(readFileSync(plugin(), "utf8")).toBe("mine");
  expect(setup().inPlace).toBe(true);
  rmSync(join(config, "plugins/helm"), { recursive: true });
  expect(setup().keepCurrent()).toBe("removed");
  expect([setup().added, setup().inPlace]).toEqual([true, false]);
  expect(existsSync(plugin())).toBe(false);
});

test("a changed copy or a developer's link is kept beside the plugins, never deleted", () => {
  mkdirSync(join(config, "plugins"), { recursive: true });
  const work = join(dir, "work"); mkdirSync(work); writeFileSync(join(work, "keep"), "x");
  symlinkSync(work, join(config, "plugins/helm"));
  const ardia = setup();
  ardia.add();
  expect(lstatSync(join(config, "helm-plugin-kept")).isSymbolicLink()).toBe(true);
  writeFileSync(plugin(), "mine");
  ardia.add();
  expect(readFileSync(join(config, "helm-plugin-kept-2/src/main.ts"), "utf8")).toBe("mine");
  expect(readFileSync(join(work, "keep"), "utf8")).toBe("x");
});

test("another Helm's address, or none, means this one is not in Ardia", () => {
  setup().add();
  expect(setup().inPlace).toBe(true);
  writeFileSync(join(config, "helm.json"), '{"url":"http://helm.localhost:9","key":"theirs"}');
  expect(setup().inPlace).toBe(false);
  rmSync(join(config, "helm.json"));
  expect(setup().inPlace).toBe(false);
  setup().add();
  expect(setup().inPlace).toBe(true);
});

test("what the person did once is remembered, and adding again asks for the switch in Ardia again", () => {
  const ardia = setup(); ardia.add();
  for (const what of ["turnedOn", "permissionsSeen", "loginSet"] as const) ardia.remember(what);
  expect([setup().turnedOn, setup().permissionsSeen, setup().loginSet]).toEqual([true, true, true]);
  setup().add();
  expect([setup().turnedOn, setup().permissionsSeen, setup().loginSet]).toEqual([false, true, true]);
});

test("someone who used Helm in Ardia before keeps what they chose", () => {
  setup().add();
  const file = join(dir, "user/ardia.json"), saved = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...saved, mode: true, login: false }));
  expect([setup().turnedOn, setup().loginSet, setup().inPlace]).toEqual([true, true, true]);
  writeFileSync(file, JSON.stringify({ ...saved, mode: false }));
  expect([setup().turnedOn, setup().loginSet]).toEqual([false, false]);
});

test("finds Ardia and its config folder where Ardia looks", () => {
  expect(ardiaConfigDir("/h", {})).toBe("/h/.config/ardia");
  expect(ardiaConfigDir("/h", { XDG_CONFIG_HOME: "/x" })).toBe("/x/ardia");
  expect(ardiaConfigDir("/h", { XDG_CONFIG_HOME: "relative" })).toBe("/h/.config/ardia");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin/ardia"), "");
  expect(findArdiaApp(dir, { PATH: `/nowhere:${join(dir, "bin")}` }, "linux")).toBe(join(dir, "bin/ardia"));
  expect(findArdiaApp(dir, { HELM_ARDIA_APP: join(dir, "missing") }, "linux")).toBeUndefined();
  expect(openArdiaCommand("/Applications/Ardia.app", "http://a", "darwin")).toEqual({ command: "/usr/bin/open", args: ["-a", "/Applications/Ardia.app", "http://a"] });
  expect(openArdiaCommand(undefined, undefined, "linux")).toBeUndefined();
});

test("the plugin this app ships is a whole manifest 3 plugin", () => {
  const files = fingerprint(resolve(import.meta.dir, "../../ardia-plugin"))!;
  const manifest = JSON.parse(readFileSync(resolve(import.meta.dir, "../../ardia-plugin/plugin.json"), "utf8"));
  expect(manifest).toMatchObject({ manifest: 3, id: "helm" });
  for (const path of [manifest.main, ...manifest.contributes.slots.map((slot: { view: string }) => slot.view)]) expect(files[path]).toBeDefined();
  // All of the folder goes into Ardia, so nothing else may lie in it.
  expect(Object.keys(files).filter((path) => !/^(plugin\.json|NOTICE|src\/[\w/-]+\.tsx?)$/.test(path))).toEqual([]);
});

test("a hotkey needs Cmd, Ctrl or Option", () => {
  for (const ok of ["Command+J", "Control+Shift+J", "Alt+Space", "CommandOrControl+J"]) expect(hasModifier(ok)).toBe(true);
  for (const no of ["J", "Shift+J", "F5", "", "Command"]) expect(hasModifier(no)).toBe(false);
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
