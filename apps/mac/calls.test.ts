/** What the app has to have in common with the rest of Helm, and can't import from there. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SETTINGS_PAGES } from "../desktop/src/lib/search-source";
import { DESKTOP_CALLS } from "../../packages/protocol/src/desktop-link";
import { HelmStreamEvent } from "../../packages/protocol/src/rpc";

const source = (name: string) => readFileSync(join(import.meta.dir, "src", name), "utf8");
const names = (text: string) => [...text.matchAll(/"([a-zA-Z]+\.[a-zA-Z]+)"/g)].map((found) => found[1]!).sort();

test("the Mac app knows the calls helmd passes on, and has somebody for each", () => {
  const calls = Object.keys(DESKTOP_CALLS).sort();
  expect(names(/KNOWN[^=]*= \[([^\]]*)\]/.exec(source("link.blood"))![1]!)).toEqual(calls);
  expect(names(source("modules.blood").split("pub fn call(")[1]!)).toEqual(calls);
});

// Electron names its folder after the package. In another one the person's setup, choices and unsent clips would be gone.
test("the Mac app goes on in the folder of the Electron app", () => {
  const { name, productName } = JSON.parse(readFileSync(join(import.meta.dir, "../desktop/package.json"), "utf8")) as { name: string; productName?: string };
  expect(source("main.blood")).toContain(`"$home/Library/Application Support/${productName ?? name}"`);
});

test("the events the Mac app listens to are helmd's", () => {
  const all = new Set<string>(HelmStreamEvent.options.map((one) => one.shape.type.value));
  const wanted = [...source("socket.blood").split("pub const EVENTS")[1]!.split("\n]")[0]!.matchAll(/"([^"]+)"/g)].map(([, name]) => name!);
  expect(wanted.length).toBeGreaterThan(5);
  expect(wanted).toContain("trigger.updated");
  expect(wanted.filter((name) => !all.has(name))).toEqual([]);
});

test("search knows the same settings pages as the one on Linux", () => {
  const pages = [...source("search_source.blood").split("pub const SETTINGS")[1]!.split("\n]")[0]!.matchAll(/\("([a-z]+)", "([^"]+)", "([^"]+)"\)/g)].map(([, id, title, words]) => [id, [title, ...words!.split("|")]]);
  expect(Object.fromEntries(pages)).toEqual(SETTINGS_PAGES);
});
