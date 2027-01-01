/** What the app has to have in common with the rest of Helm, and can't import from there. */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DESKTOP_CALLS } from "../../packages/protocol/src/desktop-link";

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
