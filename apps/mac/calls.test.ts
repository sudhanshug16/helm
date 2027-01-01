/** What the app has to have in common with the rest of Helm, and can't import from there. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP_CALLS } from "../../packages/protocol/src/desktop-link";
import { HelmStreamEvent } from "../../packages/protocol/src/rpc";

const source = (name: string) => readFileSync(join(import.meta.dir, "src", name), "utf8");
const names = (text: string) => [...text.matchAll(/"([a-zA-Z]+\.[a-zA-Z]+)"/g)].map((found) => found[1]!).sort();

test("the desktop app knows the calls helmd passes on, and has somebody for each", () => {
  const calls = Object.keys(DESKTOP_CALLS).sort();
  expect(names(/KNOWN[^=]*= \[([^\]]*)\]/.exec(source("link.blood"))![1]!)).toEqual(calls);
  expect(names(source("modules.blood").split("pub fn call(")[1]!)).toEqual(calls);
});

// Keep the existing data folder name so upgrades from earlier releases preserve setup, choices, and unsent clips.
test("the desktop app keeps its existing data folder name", () => {
  const { name, productName } = JSON.parse(readFileSync(join(import.meta.dir, "../desktop/package.json"), "utf8")) as { name: string; productName?: string };
  expect(source("main.blood")).toContain(`"$home/Library/Application Support/${productName ?? name}"`);
});

test("the events the desktop app listens to are helmd's", () => {
  const all = new Set<string>(HelmStreamEvent.options.map((one) => one.shape.type.value));
  const wanted = [...source("socket.blood").split("pub const EVENTS")[1]!.split("\n]")[0]!.matchAll(/"([^"]+)"/g)].map(([, name]) => name!);
  expect(wanted.length).toBeGreaterThan(5);
  expect(wanted).toContain("trigger.updated");
  expect(wanted.filter((name) => !all.has(name))).toEqual([]);
});

test("search knows every non-developer settings tab in SettingsView", () => {
  const pages = [...source("search_source.blood").split("pub const SETTINGS")[1]!.split("\n]")[0]!.matchAll(/\("([a-z]+)", "([^"]+)", "([^"]+)"\)/g)].map(([, id, title]) => [id, title]);
  const settingsView = readFileSync(join(import.meta.dir, "../desktop/src/views/SettingsView.tsx"), "utf8");
  const tabs = [...settingsView.split("export const SETTINGS_TABS = [")[1]!.split("] as const")[0]!.matchAll(/\{\s*id:\s*"([a-z]+)",\s*label:\s*"([^"]+)"/g)]
    .map(([, id, label]) => [id, label])
    .filter(([id]) => id !== "harnesses");
  expect(pages).toEqual(tabs);
});
