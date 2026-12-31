/** The app's own list of calls (src/link.blood) can't import the protocol's, so this holds them together. */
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
